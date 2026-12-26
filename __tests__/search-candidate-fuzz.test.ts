/** 搜索候选单属性测试：随机覆盖分段、范围校验、身份合并、共享网页多图与 NUL 拒绝。 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { LineRange, SearchCandidate, SearchPage } from "../src/engines/provider.js";
import type { SourceDescriptor } from "../src/engines/source-catalog.js";
import { webSearchResult, type WebHit } from "../src/engines/web.js";
import { validateResult, type SearchUnit } from "../src/search/candidate.js";
import { cleanResults } from "../src/search/clean.js";
import { mergeCleanedResults, rankNormalize, resultEngines, sortByWeightedScore } from "../src/search/fusion.js";
import { renderResults } from "../src/search/render.js";
import { isFuzzPropertyEnabled, loadFuzzConfig } from "./helpers/fuzz.js";

const PROPERTY_ID = "search.candidates";
const ACTIVE = isFuzzPropertyEnabled(PROPERTY_ID);
const RUN = loadFuzzConfig(PROPERTY_ID, ACTIVE).options;
const SOURCE: SourceDescriptor = {
  id: "gateway.search:alpha", group: "gateway.search", name: "alpha", displayName: "Alpha",
  kind: "gateway", account: "alpha", aliases: [], capabilities: [], enabled: true, available: true,
};
const OBJECT_PLUGINS = new Map<string, unknown>([["example", {}]]);
function rawPage(results: readonly unknown[], display?: unknown): unknown {
  return { ok: true, latencyMs: 1, results, ...(display === undefined ? {} : { display }) };
}
function validatedPage(value: unknown): SearchPage {
  const result = validateResult(value, SOURCE, OBJECT_PLUGINS);
  if (!result.ok) throw new Error(result.error.message);
  return result;
}
function unitFields(unit: SearchUnit): Pick<SearchUnit, "ref" | "key" | "version" | "text" | "range"> {
  return { ref: unit.ref, key: unit.key, version: unit.version, text: unit.text, range: unit.range };
}
function rangeLabel([start, end]: LineRange): string {
  const first = start + 1;
  const last = end + 1;
  return first === last ? `第 ${first} 行` : `第 ${first}–${last} 行`;
}
function assertRenderedHit(markdown: string, hit: { ref: string; version: string; range: LineRange; text: string }) {
  const range = hit.range[0] === 0 && hit.range[1] === 0 ? "" : ` · ${rangeLabel(hit.range)}`;
  expect(markdown).toContain(`\`${hit.ref}\`${range} · ${hit.version}`);
  expect(markdown).toContain(hit.text);
}
function okPrefix(id: string, count: number) {
  return Array.from({ length: count }, (_, i) => ({ ref: `example@ok/${id}/${i}`, text: "ok", range: [0, 0] }));
}
const CHARS = "abcdefghijklmnopqrstuvwxyz0123456789".split("");
const tokenArb = fc.array(fc.constantFrom(...CHARS), { minLength: 1, maxLength: 6 }).map((c) => c.join(""));
const sepArb = fc.constantFrom("\n", "\r\n");
const blankArb = fc.constantFrom("", " ", "\t", "  ");
interface LineSpec { blank: boolean; blankText: string; token: string; sep: string }
const lineSpecArb: fc.Arbitrary<LineSpec> = fc.record({ blank: fc.boolean(), blankText: blankArb, token: tokenArb, sep: sepArb });
function buildText(specs: readonly LineSpec[]) {
  const lines = specs.map((s, i) => (s.blank ? s.blankText : `L${i}-${s.token}`));
  const seps = specs.slice(0, -1).map((s) => s.sep);
  return { lines, seps, text: lines.map((line, i) => (i < seps.length ? line + seps[i] : line)).join("") };
}
function defaultUnits(lines: readonly string[]): { range: LineRange; text: string }[] {
  return lines.flatMap((line, i) => (line.trim() ? [{ range: [i, i] as LineRange, text: line }] : []));
}
function rangeUnits(lines: readonly string[], seps: readonly string[], ranges: readonly LineRange[]) {
  return ranges.flatMap(([start, end]) => {
    const text = lines.slice(start, end + 1)
      .map((line, i) => (i === 0 ? line : seps[start + i - 1]! + line)).join("");
    return text.trim() ? [{ range: [start, end] as LineRange, text }] : [];
  });
}
const rangeSpecArb = fc.record({ gap: fc.integer({ min: 0, max: 2 }), size: fc.integer({ min: 1, max: 3 }) });
type RangeSpec = { gap: number; size: number };
function buildRanges(lineCount: number, specs: readonly RangeSpec[]): LineRange[] {
  const ranges: LineRange[] = [];
  let cursor = 0;
  for (const spec of specs) {
    cursor += ranges.length === 0 ? 0 : spec.gap;
    if (cursor >= lineCount) break;
    const end = Math.min(cursor + spec.size - 1, lineCount - 1);
    ranges.push([cursor, end]);
    cursor = end + 1;
  }
  return ranges;
}
type InvalidKind = "negative" | "decimal" | "reversed" | "overlap" | "outOfBounds" | "both";
const INVALID: Record<InvalidKind, (i: number, id: string) => [Record<string, unknown>, string]> = {
  negative: (i, id) => [{ ref: `example@bad/${id}`, text: "a\nb\nc", range: [-1 - i, 0] }, "行号"],
  decimal: (i, id) => [{ ref: `example@bad/${id}`, text: "a\nb\nc", range: [0, 0.5 + i] }, "行号"],
  reversed: (i, id) => [{ ref: `example@bad/${id}`, text: "a\nb\nc", range: [i + 1, i] }, "起始行"],
  overlap: (i, id) => [{ ref: `example@bad/${id}`, text: "a\nb\nc\nd", ranges: [[0, i % 3], [i % 3, i % 3]] }, "范围乱序"],
  outOfBounds: (i, id) => [{ ref: `example@bad/${id}`, text: "a\nb", ranges: [[0, 2 + (i % 3)]] }, "越界"],
  both: (_i, id) => [{ ref: `example@bad/${id}`, text: "a", range: [0, 0], ranges: [[0, 0]] }, "range 和 ranges"],
};
interface MergeInput { id0: string; id1: string; version0: string; version1: string; scoreA: number; scoreB: number }
// 两源采用不同的有界单调线性尺度，验证多源融合只按源内名次而非原始分。
const alphaRawScore = (score: number): number => 100 * score + 10;
const betaRawScore = (score: number): number => score / 100;
function identityPages(input: MergeInput) {
  const { id0, id1, version0, version1, scoreA, scoreB } = input;
  const refA = `example@item/${id0}/a`, refB = `example@mirror/${id0}`, refOther = `example@item/${id1}/other`;
  const v0 = `v0-${version0}`, v1 = `v1-${version1}`;
  const sharedKey = `obj:${id0}`, otherKey = `other:${id1}`, sharedText = `shared-A-${id0}`;
  const displayA = { title: `A-${id0}`, content: `body-A-${id0}`, engines: ["fake-alpha"] };
  const displayB = { title: `B-${id1}`, content: `body-B-${id1}`, engines: ["fake-beta"] };
  const pageA = rawPage([
    { ref: refA, key: sharedKey, version: v0, text: sharedText, range: [0, 0], score: alphaRawScore(scoreA) },
    { ref: refA, key: sharedKey, version: v1, text: `version-${version1}`, range: [0, 0], score: alphaRawScore(scoreB) },
    { ref: refA, key: sharedKey, version: v0, text: `range-${id0}`, range: [1, 1], score: alphaRawScore(scoreA) },
    { ref: refOther, key: otherKey, version: v0, text: sharedText, range: [0, 0], score: alphaRawScore(scoreB) },
  ], { items: Array.from({ length: 4 }, () => displayA) });
  const pageB = rawPage([
    { ref: refB, key: sharedKey, version: v0, text: `shared-B-${id0}`, range: [0, 0], score: betaRawScore(scoreA) },
  ], { items: [displayB] });
  return { pageA, pageB, refA, refB, refOther, sharedKey, otherKey, v0, v1, sharedText };
}
interface ImageSpec { token: string; title: string; resolution: string; format: string }
const dimensionArb = fc.integer({ min: 100, max: 2000 });
const imageSpecArb: fc.Arbitrary<ImageSpec> = fc.record({
  token: tokenArb, title: tokenArb, resolution: fc.tuple(dimensionArb, dimensionArb).map(([w, h]) => `${w} x ${h}`),
  format: fc.constantFrom("jpg", "png", "webp"),
});
function galleryHits(pageId: string, images: readonly ImageSpec[]) {
  const pageUrl = `https://gallery.example/p/${pageId}`;
  const hits = images.map((img, i): WebHit => ({
    url: pageUrl, title: `Image ${i} ${img.title}`, content: "", engine: `eng-${i}`,
    imgSrc: `https://img.example/${pageId}/${i}-${img.token}.jpg`,
    resolution: img.resolution, imgFormat: img.format, imgSource: `site-${i}`,
  }));
  return { pageUrl, hits };
}
type Case =
  | { kind: "lines"; id: string; version: string; specs: LineSpec[] }
  | { kind: "ranges"; id: string; version: string; specs: LineSpec[]; rangeSpecs: RangeSpec[] }
  | { kind: "invalid"; violation: InvalidKind; prefix: number; index: number; id: string }
  | { kind: "identity"; input: MergeInput }
  | { kind: "gallery"; pageId: string; images: ImageSpec[] }
  | { kind: "nul"; id: string; prefix: number; position: number };
type CaseOf<K extends Case["kind"]> = Extract<Case, { kind: K }>;
const textFields = { id: tokenArb, version: tokenArb, specs: fc.array(lineSpecArb, { minLength: 1, maxLength: 7 }) };
const caseArb: fc.Arbitrary<Case> = fc.oneof(
  fc.record(textFields).map((input) => ({ kind: "lines" as const, ...input })),
  fc.record({ ...textFields, rangeSpecs: fc.array(rangeSpecArb, { minLength: 1, maxLength: 4 }) })
    .map((input) => ({ kind: "ranges" as const, ...input })),
  fc.record({
    violation: fc.constantFrom<InvalidKind>("negative", "decimal", "reversed", "overlap", "outOfBounds", "both"),
    prefix: fc.integer({ min: 0, max: 2 }), index: fc.integer({ min: 0, max: 5 }), id: tokenArb,
  }).map((input) => ({ kind: "invalid" as const, ...input })),
  fc.record({
    id0: tokenArb, id1: tokenArb, version0: tokenArb, version1: tokenArb,
    scoreA: fc.double({ min: 0, max: 1, noNaN: true }), scoreB: fc.double({ min: 0, max: 1, noNaN: true }),
  }).map((input) => ({ kind: "identity" as const, input })),
  fc.record({ pageId: tokenArb, images: fc.array(imageSpecArb, { minLength: 2, maxLength: 4 }) })
    .map((input) => ({ kind: "gallery" as const, ...input })),
  fc.record({ id: tokenArb, prefix: fc.integer({ min: 0, max: 2 }), position: fc.integer({ min: 0, max: 12 }) })
    .map((input) => ({ kind: "nul" as const, ...input })),
);
function expectCandidateUnits(candidate: SearchCandidate, expected: { range: LineRange; text: string }[]): void {
  const page = validatedPage(rawPage([candidate]));
  expect(page.results).toEqual([candidate]);
  const cleaned = cleanResults("source:alpha", page, {});
  const { ref, key, version } = candidate;
  expect(cleaned.results.map(unitFields)).toEqual(
    expected.map((unit) => ({ ref, key, version, text: unit.text, range: unit.range })),
  );
  const markdown = renderResults(cleaned.results, 10_000);
  for (const unit of expected) assertRenderedHit(markdown, { ref, version: version!, range: unit.range, text: unit.text });
}
function textCase(input: { id: string; version: string; specs: LineSpec[] }) {
  const model = buildText(input.specs);
  const base: SearchCandidate = { ref: `example@collection=${input.id}`, key: `collection:${input.id}`, version: `v-${input.version}`, text: model.text };
  return { model, base };
}
function checkLines(input: CaseOf<"lines">): void {
  const { model, base } = textCase(input);
  expectCandidateUnits(base, defaultUnits(model.lines));
}
function checkRanges(input: CaseOf<"ranges">): void {
  const { model, base } = textCase(input);
  const ranges = buildRanges(model.lines.length, input.rangeSpecs);
  expectCandidateUnits({ ...base, ranges }, rangeUnits(model.lines, model.seps, ranges));
}
function checkInvalid(input: CaseOf<"invalid">): void {
  const prefix = okPrefix(input.id, input.prefix);
  const [candidate, fragment] = INVALID[input.violation](input.index, input.id);
  const result = validateResult(rawPage([...prefix, candidate]), SOURCE, OBJECT_PLUGINS);
  expect(result.ok).toBe(false);
  if (result.ok) return;
  expect(result.error).toMatchObject({
    kind: "invalid",
    category: "invalid_response",
    source: SOURCE.id,
    retryable: false,
  });
  expect(result.error.message).toContain(`results.${input.prefix}`);
  expect(result.error.message).toContain(fragment);
}
function checkIdentity(input: CaseOf<"identity">): void {
  const m = identityPages(input.input);
  const v1 = `version-${input.input.version1}`, rangeText = `range-${input.input.id0}`;
  const cleanA = cleanResults("src:alpha", validatedPage(m.pageA), {});
  const cleanB = cleanResults("src:beta", validatedPage(m.pageB), {});
  expect([cleanA.results.length, cleanB.results.length]).toEqual([4, 1]);
  const merged = mergeCleanedResults([rankNormalize(cleanA.results), rankNormalize(cleanB.results)]);
  expect(merged).toHaveLength(4);
  const shared = merged.find((item) => item.origins.some((o) => o.sourceId === "src:beta"));
  expect(shared).toMatchObject({ ref: m.refA, key: m.sharedKey, version: m.v0, range: [0, 0], text: m.sharedText });
  expect(shared!.origins.map((o) => [o.sourceId, o.ref])).toEqual([["src:alpha", m.refA], ["src:beta", m.refB]]);
  expect(resultEngines(shared!)).toEqual(["src:alpha", "src:beta"]);
  expect(shared!.display?.engines).toEqual(expect.arrayContaining(["fake-alpha", "fake-beta"]));
  const other = merged.find((item) => item.key === m.otherKey);
  expect(other).toMatchObject({ ref: m.refOther, range: [0, 0], text: m.sharedText });
  expect(other!.origins).toHaveLength(1);
  const units = merged.filter((item) => item.key === m.sharedKey).map((item) => [item.version, item.range, item.text]);
  expect(units).toEqual(expect.arrayContaining([
    [m.v0, [0, 0], m.sharedText], [m.v1, [0, 0], v1], [m.v0, [1, 1], rangeText],
  ]));
  const weighted = sortByWeightedScore(merged, { "fake-alpha": 1000, "fake-beta": 0.001 });
  expect(weighted.map((item) => [item.key, item.ref, item.version, item.range])).toEqual([
    [m.sharedKey, m.refA, m.v0, [0, 0]],
    [m.sharedKey, m.refA, m.v1, [0, 0]],
    [m.sharedKey, m.refA, m.v0, [1, 1]],
    [m.otherKey, m.refOther, m.v0, [0, 0]],
  ]);
  expect(weighted.map((item) => item.origins.map((o) => [o.sourceId, o.ref, o.rank, o.score]))).toEqual([
    [["src:alpha", m.refA, 1, alphaRawScore(input.input.scoreA)], ["src:beta", m.refB, 1, betaRawScore(input.input.scoreA)]],
    [["src:alpha", m.refA, 2, alphaRawScore(input.input.scoreB)]],
    [["src:alpha", m.refA, 3, alphaRawScore(input.input.scoreA)]],
    [["src:alpha", m.refOther, 4, alphaRawScore(input.input.scoreB)]],
  ]);
  expect(weighted.map((item) => [item.fusionScore, item.rerankScore])).toEqual([
    [1, 1], [3 / 4, 3 / 4], [1 / 2, 1 / 2], [1 / 4, 1 / 4],
  ]);
  const markdown = renderResults(merged, 10_000);
  expect(markdown).toContain(`\`${m.refA}\` · ${m.v0}`);
  expect(markdown).not.toContain(`\`${m.refA}\` · 第 1 行 · ${m.v0}`);
  expect(markdown).toContain(m.sharedText);
}
function checkGallery(input: CaseOf<"gallery">): void {
  const { pageUrl, hits } = galleryHits(input.pageId, input.images);
  const pageA = validatedPage(webSearchResult(hits, 5));
  const altItems = (pageA.display?.items ?? []).map((item, i) => ({
    ...item, imgSrc: `https://alt.example/${input.pageId}/${i}.gif`,
    resolution: `9999 x ${i + 1}`, imgFormat: "gif", imgSource: `alt-site-${i}`,
  }));
  const pageB = validatedPage(rawPage(pageA.results, { items: altItems }));
  const cleanA = cleanResults("src:gallery-a", pageA, {});
  const cleanB = cleanResults("src:gallery-b", pageB, {});
  expect([cleanA.results.length, cleanB.results.length]).toEqual([hits.length, hits.length]);
  const merged = mergeCleanedResults([cleanA.results, cleanB.results]);
  expect(merged).toHaveLength(hits.length);
  const markdown = renderResults(merged, 10_000);
  for (const [i, hit] of hits.entries()) {
    const unit = merged[i]!;
    expect(unit).toMatchObject({ ref: `web@${pageUrl}`, range: [0, 0], text: hit.title });
    expect(unit.origins.map((o) => [o.sourceId, o.ref])).toEqual([
      ["src:gallery-a", `web@${pageUrl}`], ["src:gallery-b", `web@${pageUrl}`],
    ]);
    expect(unit.display).toMatchObject({
      imgSrc: hit.imgSrc, title: hit.title, resolution: hit.resolution, imgFormat: hit.imgFormat, imgSource: hit.imgSource,
    });
    expect(markdown).toContain(`![${hit.title}](${hit.imgSrc})`);
    expect(markdown).toContain(hit.resolution!);
    expect(markdown).not.toContain(`https://alt.example/${input.pageId}/${i}.gif`);
    expect(markdown).not.toContain(`9999 x ${i + 1}`);
  }
}
function checkNul(input: CaseOf<"nul">): void {
  const address = `item/${input.id}/tail`, at = Math.min(input.position, address.length);
  const cleanRef = `example@${address}`, badRef = `example@${address.slice(0, at)}\0${address.slice(at)}`;
  const candidate: SearchCandidate = { ref: cleanRef, text: "正文", range: [0, 0] };
  expect(validatedPage(rawPage([candidate])).results[0]?.ref).toBe(cleanRef);
  const result = validateResult(rawPage([...okPrefix(input.id, input.prefix), { ...candidate, ref: badRef }]), SOURCE, OBJECT_PLUGINS);
  expect(result.ok).toBe(false);
  if (result.ok) return;
  expect(result.error).toMatchObject({
    kind: "invalid",
    category: "invalid_response",
    source: SOURCE.id,
  });
  expect(result.error.message).toContain(`results.${input.prefix}`);
}

function checkCandidate(input: Case): void {
  switch (input.kind) {
    case "lines": return checkLines(input);
    case "ranges": return checkRanges(input);
    case "invalid": return checkInvalid(input);
    case "identity": return checkIdentity(input);
    case "gallery": return checkGallery(input);
    case "nul": return checkNul(input);
  }
}

describe("搜索候选属性（纯函数）", () => {
  it.skipIf(!ACTIVE)("单属性随机覆盖分段、范围、去重、多图与 NUL", () => {
    fc.assert(fc.property(caseArb, checkCandidate), RUN);
  });
});
