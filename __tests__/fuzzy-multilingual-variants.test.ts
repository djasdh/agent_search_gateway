/** 查询变体契约：原文优先、去重、保护 URL/运算符/引用与多语规范化。 */
import { describe, expect, it } from "vitest";
import { resolveQueryVariants } from "../src/search/query-variants.js";

function fuzzyVariants(query: string, explicit: readonly string[] = []): string[] {
  return resolveQueryVariants({ query, explicit, fuzzy: true, allowAuto: true });
}

describe("查询变体契约", () => {
  it("原文优先、显式变体按顺序去重，自动变体补足且最多追加三个", () => {
    const query = "cafe\u0301";
    const variants = fuzzyVariants(query, ["beta", "cafe\u0301", "beta"]);
    expect(variants).toEqual(["cafe\u0301", "beta", "café"]);

    const fullwidth = fuzzyVariants("ＡＢＣ　ＤＥＦ", ["beta", "beta", "gamma", "delta"]);
    expect(fullwidth).toEqual(["ＡＢＣ　ＤＥＦ", "beta", "gamma", "delta"]);

    const noFuzzy = resolveQueryVariants({
      query: "alpha",
      explicit: ["alpha", "beta", "beta"],
      fuzzy: false,
      allowAuto: true,
    });
    expect(noFuzzy).toEqual(["alpha", "beta"]);

    const noAuto = resolveQueryVariants({
      query: "alpha",
      explicit: ["beta"],
      fuzzy: true,
      allowAuto: false,
    });
    expect(noAuto).toEqual(["alpha", "beta"]);
  });

  it.each([
    ["cafe\u0301", ["cafe\u0301", "café"]],
    ["foo\u00a0bar", ["foo\u00a0bar", "foo bar"]],
    ["foo\u3000bar", ["foo\u3000bar", "foo bar"]],
    ["foo\u2003bar", ["foo\u2003bar", "foo bar"]],
    ["ＡＢＣ　ＤＥＦ", ["ＡＢＣ　ＤＥＦ", "ABC DEF"]],
    ["foo-bar_baz", ["foo-bar_baz", "foo bar baz"]],
    ["foo－bar", ["foo－bar", "foo-bar", "foo bar"]],
    ["foo_bar", ["foo_bar", "foo bar"]],
  ])("规范化组合字符、空白、全角与连字符：%s", (query, expected) => {
    expect(fuzzyVariants(query)).toEqual(expected);
  });

  it.each([
    ["https://example.com/a-b"],
    ["www.example.com/a-b"],
    ["data:text/plain,a-b"],
    ["report-file.png"],
    ["site:example.com foo-bar"],
    ['"foo-bar" baz'],
    ["file@abc-def"],
    ["plugin@abc-def"],
    ["foo -bar-baz"],
    ["foo +bar-baz"],
    ["foo (bar-baz)"],
    ["foo | bar-baz"],
    ["foo AND bar-baz"],
    ["foo OR bar-baz"],
    ["foo NOT bar-baz"],
  ])("保护 URL、运算符与对象引用不生成自动变体：%s", (query) => {
    expect(fuzzyVariants(query)).toEqual([query]);
  });

  it.each([
    ["ｈｔｔｐｓ：／／ｅｘａｍｐｌｅ．ｃｏｍ／ａ－ｂ"],
    ["ｗｗｗ．ｅｘａｍｐｌｅ．ｃｏｍ／ａ－ｂ"],
    ["ｄａｔａ：ｔｅｘｔ／ｐｌａｉｎ，ａ－ｂ"],
    ["//example.com/a-b"],
    ["site：example.com foo-bar"],
    ["＂foo-bar＂ baz"],
  ])("NFKC 后才显现的 URL/运算符/引用仍须保护：%s", (query) => {
    expect(fuzzyVariants(query)).toEqual([query]);
  });

  it.each([
    ["state\u2010of\u2010the\u2010art", "state of the art"],
    ["state\u2011of\u2011the\u2011art", "state of the art"],
  ])("Unicode 连字符也生成分词变体：%s", (query, expected) => {
    expect(fuzzyVariants(query)).toContain(expected);
  });
});
