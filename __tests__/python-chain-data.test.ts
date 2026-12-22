import { cwd } from "node:process";
import { describe, expect, it } from "vitest";
import { runPython } from "../src/python/runner.js";

const PYTHON = process.env.PYTHON ?? "python3";

function pyJson(value: unknown): string {
  return JSON.stringify(JSON.stringify(value));
}

async function runData(code: string) {
  return await runPython({
    executable: PYTHON,
    cwd: cwd(),
    code,
    timeoutMs: 15_000,
    call: async () => {
      throw new Error("数据函数不应调用宿主");
    },
  });
}

function expectDataOk(
  result: Awaited<ReturnType<typeof runPython>>,
  stdout: string,
): void {
  expect(result, result.stderr).toEqual({ exitCode: 0, stdout, stderr: "" });
}

describe("Python 真实进程：fuzzy_search/fuzzy_match 映射与多语", () => {
  it("fuzzy_search 映射输入按键与记录 text/ref 搜索并返回原始值", async () => {
    const records = {
      next: { ref: "chain@page=3", text: "下一页", payload: { id: 1 } },
      prev: { ref: "chain@page=1", text: "上一页", payload: { id: 2 } },
      self: "chain@page=2",
    };
    const same = { same: { ref: "x@same", text: "same", extra: { marker: true } } };
    const code = [
      "import json",
      "from asg import fuzzy_search",
      `records = json.loads(${pyJson(records)})`,
      `same = json.loads(${pyJson(same)})`,
      "by_key = fuzzy_search('next', records, threshold=100)",
      "assert by_key == [records['next']] and by_key[0] is records['next'], by_key",
      "by_text = fuzzy_search('上一页', records, threshold=100)",
      "assert by_text == [records['prev']] and by_text[0] is records['prev'], by_text",
      "by_string = fuzzy_search('chain@page=2', records, threshold=100)",
      "assert by_string == [records['self']] and by_string[0] is records['self'], by_string",
      "by_ref = fuzzy_search('chain@page=3', records, threshold=100)",
      "assert by_ref == [records['next']] and by_ref[0] is records['next'], by_ref",
      "once = fuzzy_search('same', same, threshold=100)",
      "assert len(once) == 1 and once[0] is same['same'], once",
      "print('mapping_search_ok')",
    ].join("\n");

    expectDataOk(await runData(code), "mapping_search_ok\n");
  });

  it("fuzzy_match 映射返回原始值，并按关系名、text、ref 唯一命中或拒绝同分", async () => {
    const records = {
      next: { ref: "chain@page=3", text: "下一页", payload: { id: 1 } },
      prev: { ref: "chain@page=1", text: "上一页", payload: { id: 2 } },
      other: { ref: "chain@page=9", text: "无关页" },
    };
    const ties = {
      a: { ref: "x@a", text: "同名" },
      b: { ref: "x@b", text: "同名" },
    };
    const cross = {
      next: { ref: "x@c", text: "别的" },
      other: { ref: "x@d", text: "next" },
    };
    const code = [
      "import json",
      "from asg import fuzzy_match",
      `records = json.loads(${pyJson(records)})`,
      `ties = json.loads(${pyJson(ties)})`,
      `cross = json.loads(${pyJson(cross)})`,
      "assert fuzzy_match('next', records) is records['next']",
      "assert fuzzy_match('上一页', records) is records['prev']",
      "assert fuzzy_match('chain@page=1', records) is records['prev']",
      "assert fuzzy_match('完全无关查询', records) is None",
      "for word, candidates in (('同名', ties), ('next', cross)):",
      "    try:",
      "        fuzzy_match(word, candidates)",
      "    except ValueError:",
      "        pass",
      "    else:",
      "        raise AssertionError((word, candidates))",
      "print('mapping_match_ok')",
    ].join("\n");

    expectDataOk(await runData(code), "mapping_match_ok\n");
  });

  it("fuzzy_search/fuzzy_match 支持 NFKC、大小写折叠与多语种文本", async () => {
    const records = {
      full: { ref: "x@full", text: "ＡＰＰＬＥ" },
      de: { ref: "x@de", text: "Straße" },
      el: { ref: "x@el", text: "Σοφία" },
      ru: { ref: "x@ru", text: "ПРИВЕТ" },
      ja: { ref: "x@ja", text: "ﾃﾞｰﾀ" },
      zh: { ref: "x@zh", text: "数据库事务" },
    };
    const keyed = { "ＡＰＰＬＥ": { ref: "x@key" } };
    const tie = {
      de: { text: "Straße" },
      ascii: { text: "STRASSE" },
    };
    const code = [
      "import json",
      "from asg import fuzzy_match, fuzzy_search",
      `records = json.loads(${pyJson(records)})`,
      `keyed = json.loads(${pyJson(keyed)})`,
      `tie = json.loads(${pyJson(tie)})`,
      "checks = [",
      "    ('apple', records['full']),",
      "    ('STRASSE', records['de']),",
      "    ('σοφία', records['el']),",
      "    ('привет', records['ru']),",
      "    ('データ', records['ja']),",
      "    ('数据库事务', records['zh']),",
      "]",
      "for query, expected in checks:",
      "    hits = fuzzy_search(query, records, threshold=100)",
      "    assert hits == [expected] and hits[0] is expected, (query, hits)",
      "approx = fuzzy_search('数据库事物', records, threshold=70, limit=1)",
      "assert approx == [records['zh']] and approx[0] is records['zh'], approx",
      "assert fuzzy_match('STRASSE', records, threshold=100) is records['de']",
      "assert fuzzy_match('データ', records, threshold=100) is records['ja']",
      "assert fuzzy_match('apple', keyed, threshold=100) is keyed['ＡＰＰＬＥ']",
      "try:",
      "    fuzzy_match('strasse', tie, threshold=100)",
      "except ValueError:",
      "    pass",
      "else:",
      "    raise AssertionError('NFKC 与大小写折叠后的同分未拒绝')",
      "print('unicode_ok')",
    ].join("\n");

    expectDataOk(await runData(code), "unicode_ok\n");
  });

  it("fuzzy_search 映射保持阈值、limit 和输入顺序，空映射返回空列表", async () => {
    const records: Record<string, { ref: string; text: string }> = {};
    for (let index = 0; index < 5; index += 1) {
      records[`k${index}`] = { ref: `x@${index}`, text: `apple${String(index).padStart(2, "0")}` };
    }
    const code = [
      "import json",
      "from asg import fuzzy_search",
      `records = json.loads(${pyJson(records)})`,
      "hits = fuzzy_search('apple', records, limit=2, threshold=70)",
      "assert [hit['ref'] for hit in hits] == ['x@0', 'x@1'], hits",
      "assert hits[0] is records['k0'] and hits[1] is records['k1'], hits",
      "three = fuzzy_search('apple', records, limit=3, threshold=10)",
      "assert len(three) == 3 and all(hit is records[f'k{i}'] for i, hit in enumerate(three)), three",
      "assert fuzzy_search('apple', {}) == []",
      "print('limit_ok')",
    ].join("\n");

    expectDataOk(await runData(code), "limit_ok\n");
  });

  it("fuzzy_match/fuzzy_search 对列表记录同时使用 text 与 ref 并拒绝最高分并列", async () => {
    const rows = [
      { ref: "x@item=1", text: "Alpha" },
      { ref: "x@item=2", text: "Beta" },
    ];
    const tie = [
      { ref: "x@dup=1", text: "Zeta" },
      { ref: "x@dup=2", text: "Zeta" },
    ];
    const code = [
      "import json",
      "from asg import fuzzy_match, fuzzy_search",
      `rows = json.loads(${pyJson(rows)})`,
      `tie = json.loads(${pyJson(tie)})`,
      "assert fuzzy_match('Alpha', rows) is rows[0]",
      "assert fuzzy_match('x@item=2', rows, threshold=100) is rows[1]",
      "assert fuzzy_match('ｘ＠ｉｔｅｍ＝２', rows, threshold=100) is rows[1]",
      "hits = fuzzy_search('x@item=1', rows, threshold=100)",
      "assert hits == [rows[0]] and hits[0] is rows[0], hits",
      "try:",
      "    fuzzy_match('Zeta', tie)",
      "except ValueError:",
      "    pass",
      "else:",
      "    raise AssertionError('列表记录最高分并列未拒绝')",
      "print('records_ok')",
    ].join("\n");

    expectDataOk(await runData(code), "records_ok\n");
  });

  it("长摘要中的完整标题在默认阈值下仍命中，无关候选不误命中", async () => {
    const title = "AbortSignal: timeout() static method";
    const code = [
      "from asg import fuzzy_match, fuzzy_search",
      `title = ${pyJson(title)}`,
      "for n in (0, 5, 50, 500):",
      "    text = title + ' - Web APIs | MDN ' + 'more text ' * n",
      "    items = [{'ref': 'web@https://developer.mozilla.org/en-US/docs/Web/API/AbortSignal/timeout_static', 'text': text}]",
      "    assert fuzzy_search(title, items) == items, (n, fuzzy_search(title, items))",
      "    assert fuzzy_search(title, items, key='text') == items, n",
      "    assert fuzzy_match(title, items) is items[0], n",
      "unrelated = [{'ref': 'web@https://example.test/cooking', 'text': 'Completely unrelated result about cooking recipes'}]",
      "assert fuzzy_search(title, unrelated) == [], fuzzy_search(title, unrelated)",
      "assert fuzzy_match(title, unrelated) is None",
      "print('long_title_ok')",
    ].join("\n");

    expectDataOk(await runData(code), "long_title_ok\n");
  });

  it("规范化完全相等优先于包含子串，同等完整匹配仍按约定抛歧义", async () => {
    const code = [
      "from asg import fuzzy_match, fuzzy_search",
      "assert fuzzy_match('exa', ['exa', 'example']) == 'exa'",
      "assert fuzzy_match('exa', ['example', 'exa']) == 'exa'",
      "assert fuzzy_match('ＥＸＡ', ['example', 'exa']) == 'exa'",
      "hits = fuzzy_search('exa', ['example', 'exa', 'example2'], limit=2)",
      "assert hits == ['exa', 'example'], hits",
      "for items in (['exa', 'exa'], ['example', 'example2']):",
      "    try:",
      "        fuzzy_match('exa', items)",
      "    except ValueError:",
      "        pass",
      "    else:",
      "        raise AssertionError(('同等完整匹配未抛歧义', items))",
      "print('exact_priority_ok')",
    ].join("\n");

    expectDataOk(await runData(code), "exact_priority_ok\n");
  });
});

