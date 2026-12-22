import { describe, expect, it } from "vitest";
import type { SearchCandidate, SearchPage } from "../src/engines/provider.js";
import { webSearchResult, type WebHit } from "../src/engines/web.js";
import { cleanResults, type CleanOptions } from "../src/search/clean.js";
import { renderResults } from "../src/search/render.js";

function web(hits: WebHit[], options: CleanOptions = {}) {
  const page = webSearchResult(hits.map((hit) => ({ url: "https://example.com/page", title: "Example", ...hit })), 1);
  return cleanResults("web-test", page, options);
}

describe("网页源构造与候选清洗", () => {
  it("网页源过滤空 title/url 与非法协议；图片无标题时允许直链", () => {
    const out = web([{}, { url: "" }, { url: "javascript:alert(1)" }, { url: "https://a.example/", title: "" },
      { url: "https://b.example/", title: "", imgSrc: "https://img.example/p.jpg" }]);
    expect(out.results.map((r) => r.ref)).toEqual(["web@https://example.com/page", "web@https://b.example/"]);
    expect(renderResults(out.results)).toContain("![图片](https://img.example/p.jpg)");
  });

  it("网页源声明去跟踪参数的 key，保留读取地址与原始名次", () => {
    const out = web([
      { url: "https://example.com/a?utm_source=x#section" }, { url: "https://example.com/a" },
      { url: "https://example.com/b" },
    ]);
    expect(out.results).toHaveLength(2);
    expect(out.results[0]).toMatchObject({ key: "web@https://example.com/a", ref: "web@https://example.com/a?utm_source=x#section" });
    expect(out.results[1].origins[0].rank).toBe(3);
  });

  it("解码网页实体，显示长度不改变检索输入与展示原文", () => {
    const out = web([{ content: "a &amp; b   <script>x</script>" }]);
    expect(renderResults(out.results, 5)).toContain("a & b…");
    expect(out.results[0].text).toBe("Example a & b <script>x</script>");
    expect(out.results[0].display?.content).toBe("a & b <script>x</script>");
  });

  it("清洗阶段不按源内分过滤，缺分保持原样且不伪造", () => {
    const out = web([
      { url: "https://low.example/", score: 0.3 },
      { url: "https://high.example/", score: 0.8 },
      { url: "https://other.test" },
    ], { minScore: 0.5 });
    expect(out.results.map((r) => r.score)).toEqual([0.3, 0.8, undefined]);
    expect(out.results.map((r) => r.origins[0].rank)).toEqual([1, 2, 3]);
  });

  it("不过早切片，单引擎与图片信息按原始下标配对", () => {
    const out = web(Array.from({ length: 10 }, (_, i) => ({
      url: `https://e.com/${i}`, engine: `eng-${i}`, imgSrc: `https://img.example/${i}.jpg`,
      thumbnailSrc: `https://img.example/${i}-thumb.jpg`, resolution: "1920 x 1080", imgFormat: "jpg", imgSource: "Example",
    })));
    expect(out.results).toHaveLength(10);
    expect(out.results[9].display).toMatchObject({ engines: ["eng-9"], imgSrc: "https://img.example/9.jpg",
      thumbnailSrc: "https://img.example/9-thumb.jpg", resolution: "1920 x 1080", imgFormat: "jpg", imgSource: "Example" });
  });

  it("只有 web@ 应用域名、垃圾文件过滤；私有引用既不解析也不改写", () => {
    const ref = "example@https://spam.com/xx.xml?user=X@Y#z";
    const page: SearchPage = { ok: true, latencyMs: 1, results: [
      { ref: "web@https://spam.com/x", text: "spam" }, { ref: "web@https://ok.example/sitemap.xml", text: "junk" },
      { ref, text: "内容" }, { ref: "web@https://good.com/y", text: "good" },
    ] };
    const out = cleanResults("alpha", page, { shouldBlock: (h) => h === "spam.com" });
    expect(out.blockedCount).toBe(2);
    expect(out.results.map((r) => r.ref)).toEqual([ref, "web@https://good.com/y"]);
    expect(out.results[0].url).toBeUndefined();
  });
});

describe("对象原始行定位", () => {
  const ref = "example@video.comment.s0b9=123";
  const text = "第一条\r\n\r\n第二条上半段\r\n第二条下半段\n第三条";
  function units(...results: SearchCandidate[]) {
    return cleanResults("alpha", { ok: true, latencyMs: 1, results }, {}).results;
  }

  it("空白行占行号，显式范围保留原文，不选中的行不参与", () => {
    expect(units({ ref, text }).map((r) => r.range)).toEqual([[0, 0], [2, 2], [3, 3], [4, 4]]);
    const selected = units({ ref, text, ranges: [[0, 0], [2, 3]] });
    expect(selected.map(({ range, text }) => [range, text])).toEqual([
      [[0, 0], "第一条"], [[2, 3], "第二条上半段\r\n第二条下半段"],
    ]);
    expect(units({ ref, text, ranges: [] })).toEqual([]);
  });

  it("已分段的多行命中只保留一个单元；原始范围、版本或业务键不同不会碰撞", () => {
    const hit: SearchCandidate = { ref, text: "上\n下", version: "v7", range: [17, 18] };
    const out = units(hit, hit, { ...hit, version: "v8" }, { ...hit, range: [19, 20] }, { ...hit, key: "other" });
    expect(out).toHaveLength(4);
    expect(out[0]).toMatchObject(hit);
  });
});
