import { describe, expect, it } from "vitest";
import type { CleanedResult } from "../src/search/clean.js";
import { renderResults, renderSearchMarkdown } from "../src/search/render.js";
import type { SearchDisplayItem } from "../src/engines/provider.js";

function web(overrides: SearchDisplayItem = {}): CleanedResult {
  return {
    ref: "web@https://page.example/a", text: "Web Title web content", range: [0, 0], origins: [],
    url: "https://page.example/a",
    display: { title: "Web Title", content: "web content", engines: ["ddg"], ...overrides },
    score: 0.9,
  };
}

function image(overrides: SearchDisplayItem = {}): CleanedResult {
  return {
    ref: "web@https://page.example/photo", text: "Cat Photo", range: [0, 0], origins: [],
    url: "https://page.example/photo",
    display: {
      title: "Cat Photo", content: "", engines: ["bing images"],
      imgSrc: "https://img.example/cat.jpg", ...overrides,
    },
    score: 3,
  };
}

describe("renderResults 图片结果", () => {
  it("图片结果输出 markdown 图片 + 来源页 + 尺寸/格式/引擎，且不重复来源 URL 或默认范围", () => {
    const text = renderResults([
      image({ resolution: "1920 x 1080", imgFormat: "jpg", imgSource: "Example" }),
    ]);
    expect(text).toContain("1. ![Cat Photo](https://img.example/cat.jpg)");
    expect(text).toContain("[来源页](https://page.example/photo)");
    expect(text).toContain("1920 x 1080");
    expect(text).toContain("jpg");
    expect(text).toContain("Example");
    expect(text).toContain("bing images");
    expect(text).toContain("score 3.00");
    expect(text.match(/https:\/\/page\.example\/photo/g)).toHaveLength(1);
    expect(text).not.toContain("web@https://page.example/photo");
    expect(text).not.toContain("0–0");
  });

  it("只有缩略图时标注「缩略图」并沿用缩略图直链", () => {
    const text = renderResults([
      image({ imgSrc: undefined, thumbnailSrc: "https://img.example/thumb.jpg" }),
    ]);
    expect(text).toContain("![Cat Photo](https://img.example/thumb.jpg)");
    expect(text).toContain("缩略图");
  });

  it("无标题的图片结果题注回退为「图片」", () => {
    const text = renderResults([image({ title: "" })]);
    expect(text).toContain("![图片](https://img.example/cat.jpg)");
  });

  it("标题里的方括号被转义，不破坏链接语法", () => {
    const text = renderResults([image({ title: "a [b] c" })]);
    expect(text).toContain("![a \\[b\\] c](https://img.example/cat.jpg)");
  });

  it("仅有 category=images 但无直链时退回网页渲染", () => {
    const text = renderResults([image({ imgSrc: undefined, thumbnailSrc: undefined })]);
    expect(text).not.toContain("![");
    expect(text).toContain("[Cat Photo](https://page.example/photo)");
  });

  it("网页结果保留标题、链接、元数据、来源与命中正文，不重复标题、URL 或默认 0–0", () => {
    const text = renderResults([web()]);
    expect(text).toBe(
      "1. [Web Title](https://page.example/a) · ddg · score 0.90\n" +
      "   web content",
    );
    expect(text.match(/Web Title/g)).toHaveLength(1);
    expect(text.match(/web content/g)).toHaveLength(1);
    expect(text.match(/https:\/\/page\.example\/a/g)).toHaveLength(1);
    expect(text).not.toContain("web@");
    expect(text).not.toContain("0–0");
  });

  it("网页结果交付有效范围（零基转一基）与版本、实际命中，不让 display.content 代替命中", () => {
    const text = renderResults([{
      ref: "web@https://page.example/a",
      text: "Web Title 实际命中正文",
      range: [2, 3],
      version: "v2",
      origins: [],
      url: "https://page.example/a",
      display: { title: "Web Title", content: "展示摘要不能替代命中", engines: ["ddg"] },
      score: 0.9,
    }]);
    expect(text).toContain("第 3–4 行 · v2");
    expect(text).toContain("实际命中正文");
    expect(text).not.toContain("web@https://page.example/a");
    expect(text).not.toContain("2–3");
    expect(text).not.toContain("展示摘要不能替代命中");
  });
});

describe("精简 Markdown 回归", () => {
  it("普通网页的长 URL 只出现一次，保留标题链接与可读正文", () => {
    const url = `https://page.example/${"long-segment/".repeat(20)}article`;
    const text = renderResults([{
      ref: `web@${url}`,
      text: "长链接标题 命中正文",
      range: [0, 0],
      origins: [],
      url,
      display: { title: "长链接标题", content: "命中正文", engines: ["ddg"] },
      score: 0.8,
    }]);
    expect(text.split(url)).toHaveLength(2);
    expect(text).toContain(`[长链接标题](${url})`);
    expect(text).toContain("命中正文");
    expect(text).not.toContain("web@");
    expect(text).not.toContain("0–0");
    const legacy = `1. [长链接标题](${url}) · ddg · score 0.80\n   \`web@${url}\` · 0–0\n   命中正文`;
    expect(text.length).toBeLessThan(legacy.length);
  });

  it("对象结果保留与 URL 无关的对象引用、版本、来源，且零范围不显示", () => {
    const text = renderResults([{
      ref: "example@item=42",
      text: "对象正文",
      range: [0, 0],
      version: "v7",
      origins: [],
      display: { title: "对象标题", content: "对象正文", engines: ["video"] },
    }]);
    expect(text).toContain("`example@item=42` · v7");
    expect(text).toContain("v7");
    expect(text).toContain("video");
    expect(text).toContain("对象正文");
    expect(text).not.toContain("第 1 行");
    expect(text).not.toContain("0–0");
    expect(text).not.toMatch(/·\s*·/);
  });

  it("不同于链接 URL 的引用仍保留，仅省略与 URL 完全相同的 web@ 引用", () => {
    const text = renderResults([{
      ref: "web@https://canonical.example/page",
      text: "正文",
      range: [0, 0],
      origins: [],
      url: "https://page.example/a",
      display: { title: "标题", content: "正文", engines: ["ddg"] },
    }]);
    expect(text).toContain("[标题](https://page.example/a)");
    expect(text).toContain("`web@https://canonical.example/page`");
    expect(text).toContain("正文");
    expect(text).not.toContain("0–0");
  });

  it("有效范围从首行开始时仍按一基注明完整行号", () => {
    const text = renderResults([{
      ref: "web@https://page.example/a",
      text: "标题 正文",
      range: [0, 2],
      origins: [],
      url: "https://page.example/a",
      display: { title: "标题", content: "正文", engines: ["ddg"] },
    }]);
    expect(text).toContain("第 1–3 行");
    expect(text).not.toContain("0–2");
  });

  it("无标题网页仍输出可打开的正文链接且不重复 URL 或默认范围", () => {
    const url = "https://page.example/no-title";
    const text = renderResults([{
      ref: `web@${url}`,
      text: "没有标题的命中正文",
      range: [0, 0],
      origins: [],
      url,
      display: { content: "没有标题的命中正文", engines: ["ddg"] },
    }]);
    expect(text).toContain(`[没有标题的命中正文](${url})`);
    expect(text.split(url)).toHaveLength(2);
    expect(text).not.toContain("web@");
    expect(text).not.toContain("0–0");
  });

  it("非网页图片保留对象引用、版本与图片直链，零范围不显示", () => {
    const text = renderResults([{
      ref: "example@image=123",
      text: "图片描述",
      range: [0, 0],
      version: "snap-1",
      origins: [],
      display: { title: "日落", content: "图片描述", engines: ["reverse"], imgSrc: "https://img.example/sun.jpg" },
    }]);
    expect(text).toContain("1. ![日落](https://img.example/sun.jpg)");
    expect(text).toContain("`example@image=123` · snap-1");
    expect(text).toContain("snap-1");
    expect(text).not.toContain("第 1 行");
    expect(text).not.toContain("0–0");
    expect(text).not.toMatch(/·\s*·/);
  });
});

describe("带图片分段与截断展示", () => {
  it("多个图片分段分别交付有效范围/版本与各自命中文本，并省略重复来源 URL", () => {
    const base = {
      ref: "web@https://page.example/img",
      origins: [],
      url: "https://page.example/img",
      version: "v3",
      display: {
        title: "Cat",
        content: "多个分段共用的展示摘要",
        engines: ["bing images"],
        imgSrc: "https://img.example/cat.jpg",
        resolution: "800 x 600",
      },
    };
    const text = renderResults([
      { ...base, text: "第一段命中", range: [0, 0], score: 0.8 },
      { ...base, text: "第二段命中", range: [1, 2], score: 0.7 },
    ]);
    expect(text).toContain("   v3");
    expect(text).toContain("第 2–3 行 · v3");
    expect(text).toContain("第一段命中");
    expect(text).toContain("第二段命中");
    expect(text).not.toContain("web@https://page.example/img");
    expect(text).not.toContain("0–0");
    expect(text).not.toContain("多个分段共用的展示摘要");
    expect(text.match(/!\[Cat\]\(https:\/\/img\.example\/cat\.jpg\)/g)).toHaveLength(2);
    expect(text.match(/\[来源页\]\(https:\/\/page\.example\/img\)/g)).toHaveLength(2);
    expect(text.match(/https:\/\/page\.example\/img/g)).toHaveLength(2);
    expect(text).toContain("800 x 600");
  });

  it("非网页图片分段同样交付对象引用、有效行范围与命中文本", () => {
    const base = {
      ref: "example@image=123",
      origins: [],
      version: "snap-1",
      display: { title: "日落", content: "共用展示", engines: ["reverse"], imgSrc: "https://img.example/sun.jpg" },
    };
    const text = renderResults([
      { ...base, text: "描述第一行", range: [0, 0] },
      { ...base, text: "描述第二行", range: [1, 1] },
    ]);
    expect(text).toContain("`example@image=123` · snap-1");
    expect(text).toContain("`example@image=123` · 第 2 行 · snap-1");
    expect(text).toContain("描述第一行");
    expect(text).toContain("描述第二行");
    expect(text).not.toContain("第 1 行");
    expect(text).not.toContain("0–0");
    expect(text).not.toContain("1–1");
    expect(text).not.toContain("共用展示");
  });

  it("展示截断不改变定位，也不修改结构化命中", () => {
    const longText = "A".repeat(100);
    const result: CleanedResult = {
      ref: "obj@item=1",
      text: longText,
      range: [4, 4],
      version: "v9",
      origins: [],
      display: { title: "长文本", content: "display 摘要" },
    };
    const text = renderResults([result], 8);
    expect(text).toContain("`obj@item=1` · 第 5 行 · v9");
    expect(text).toContain("AAAAAAAA…");
    expect(text).not.toContain(longText);
    expect(result.text).toBe(longText);
    expect(result.range).toEqual([4, 4]);
    expect(result.version).toBe("v9");
  });

  it("题名恰等于一段命中时完整展示命中，不回退到独立展示摘要", () => {
    const text = renderResults([{
      ref: "obj@collection=42",
      text: "第二条",
      range: [1, 2],
      version: "v7",
      origins: [],
      display: { title: "第二条", content: "独立摘要不能替代命中", engines: ["video"] },
    }]);
    expect(text).toContain("`obj@collection=42` · 第 2–3 行 · v7");
    expect(text).toContain("\n   第二条");
    expect(text).not.toContain("独立摘要不能替代命中");
  });

  it("跨行命中以标题开头时不裁掉换行与前导空白，也不回退到展示摘要", () => {
    const hit = "标题\n  第二行仍属原始命中";
    const text = renderResults([{
      ref: "web@https://page.example/seg",
      text: hit,
      range: [1, 2],
      version: "v4",
      origins: [],
      url: "https://page.example/seg",
      display: { title: "标题", content: "独立摘要", engines: ["ddg"] },
    }]);
    expect(text).toContain("第 2–3 行 · v4");
    expect(text).not.toContain("web@https://page.example/seg");
    expect(text).toContain(`\n   ${hit}`);
    expect(text).not.toContain("独立摘要");
  });

  it("普通网页仅标题与正文精确拼接时省略重复标题与默认定位，其余情况完整展示命中", () => {
    const text = renderResults([{
      ref: "web@https://page.example/exact",
      text: "标题 正文内容",
      range: [0, 0],
      origins: [],
      url: "https://page.example/exact",
      display: { title: "标题", content: "正文内容", engines: ["ddg"] },
    }]);
    expect(text).not.toContain("web@https://page.example/exact");
    expect(text).not.toContain("0–0");
    expect(text.match(/标题/g)).toHaveLength(1);
    expect(text).toContain("正文内容");
  });
});

describe("renderSearchMarkdown", () => {
  it("图片结果混排时可整篇渲染", () => {
    const text = renderSearchMarkdown({
      query: "cat",
      results: [image(), web()],
      latencyMs: 42,
    });
    expect(text).toContain("# Search: cat");
    expect(text).toContain("2 个结果");
    expect(text).toContain("![Cat Photo](https://img.example/cat.jpg)");
    expect(text).toContain("[Web Title](https://page.example/a)");
  });

  it("无结果时给出建议文案", () => {
    const text = renderSearchMarkdown({ query: "nope", results: [], latencyMs: 1 });
    expect(text).toContain("*没有找到结果。*");
  });
});
