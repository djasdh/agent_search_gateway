#!/usr/bin/env python3
"""数据能力冒烟测试：asg_data 模糊匹配/文本解析，以及真实 Polars、XlsxWriter、RapidFuzz。"""

from __future__ import annotations

import datetime as dt
import sys
import tempfile
import zipfile
from decimal import Decimal
from pathlib import Path
from types import SimpleNamespace
from xml.etree import ElementTree as ET

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "runtime" / "python"))

import polars as pl
import rapidfuzz
import xlsxwriter
from rapidfuzz import fuzz

from asg_data import fuzzy_match, fuzzy_search, parse_text


def _expect_raises(error_type, fn, *args, **kwargs):
    try:
        fn(*args, **kwargs)
    except error_type:
        return
    raise AssertionError(f"应抛出 {error_type.__name__}：{fn.__name__}{args!r} {kwargs!r}")


def test_fuzzy_search_defaults_and_objects():
    items = ["apple", "apples", "axxxx", "zxcvbnm"]
    hits = fuzzy_search("APPLE", items)
    assert isinstance(hits, list)
    assert hits == ["apple", "apples"]
    assert fuzzy_search("apple", ["zzzzzz", "xxxxxx"]) == []
    assert fuzzy_search("apple", []) == []


def test_fuzzy_search_default_mapping_fields():
    text_item = {"id": 1, "text": "Apple"}
    ref_item = {"id": 2, "ref": "banana"}
    both_item = {"id": 3, "text": "cherry", "ref": "date"}
    title_item = {"id": 4, "title": "Keyboard"}
    null_item = {"id": 5, "title": None, "text": "Mouse", "ref": None}
    assert fuzzy_search("apple", [text_item], threshold=100) == [text_item]
    assert fuzzy_search("apple", [text_item], threshold=100)[0] is text_item
    assert fuzzy_search("banana", [ref_item], threshold=100)[0] is ref_item
    assert fuzzy_search("cherry", [both_item], threshold=100)[0] is both_item
    assert fuzzy_search("keyboard", [title_item], threshold=100)[0] is title_item
    assert fuzzy_search("mouse", [null_item], threshold=100)[0] is null_item
    links = {"following": {"title": "Next Page", "text": "下一页", "ref": "chain@page=2"}}
    assert fuzzy_search("following", links, threshold=100)[0] is links["following"]
    assert fuzzy_search("Next Page", links, threshold=100)[0] is links["following"]


def test_fuzzy_search_key_field_and_callable():
    rows = [
        {"id": 1, "name": "banana"},
        {"id": 2, "name": "apple"},
        {"id": 3, "name": "apples"},
    ]
    by_field = fuzzy_search("apple", rows, key="name", threshold=80)
    assert [row["id"] for row in by_field] == [2, 3]
    assert by_field[0] is rows[1] and by_field[1] is rows[2]

    split = [
        {"id": 1, "title": "alpha", "text": "beta", "ref": "gamma"},
        {"id": 2, "title": "beta", "text": "alpha", "ref": "alpha"},
    ]
    assert [row["id"] for row in fuzzy_search("alpha", split, key="title", threshold=100)] == [1]
    assert [row["id"] for row in fuzzy_search("alpha", split, key="text", threshold=100)] == [2]
    assert fuzzy_search("alpha", split, key="ref", threshold=100)[0] is split[1]
    links = {"following": {"title": "Next Page", "text": "下一页", "ref": "chain@page=2"}}
    assert fuzzy_search("following", links, key="title", threshold=100) == []
    assert fuzzy_match("Next Page", links, key="title", threshold=100) is links["following"]

    records = [
        SimpleNamespace(label="banana"),
        SimpleNamespace(label="apple"),
        SimpleNamespace(label="apples"),
    ]
    by_callable = fuzzy_search("apple", records, key=lambda item: item.label, threshold=80)
    assert by_callable == [records[1], records[2]]
    assert by_callable[0] is records[1] and by_callable[1] is records[2]


def test_fuzzy_search_nfkc_casefold():
    items = ["Straße", "strasse", "apple"]
    hits = fuzzy_search("ＳＴＲＡＳＳＥ", items, threshold=100)
    assert hits == ["Straße", "strasse"]
    assert hits[0] is items[0] and hits[1] is items[1]
    assert fuzzy_search("ＡＰＰＬＥ", ["apple"], threshold=100) == ["apple"]
    assert fuzzy_search("strasse", ["Straße"], threshold=100) == ["Straße"]


def test_fuzzy_search_threshold_order_and_limit():
    items = ["apple", "apples", "axxxx"]
    assert fuzzy_search("apple", items, threshold=100) == ["apple"]
    assert fuzzy_search("apple", items, threshold=70) == ["apple", "apples"]
    assert fuzzy_search("apple", items, threshold=10) == ["apple", "apples", "axxxx"]

    many = [{"id": index, "name": f"apple{index:02d}"} for index in range(12)]
    assert [hit["id"] for hit in fuzzy_search("apple", many, key="name")] == list(range(10))
    limited = fuzzy_search("apple", many, key="name", limit=3)
    assert [hit["id"] for hit in limited] == [0, 1, 2]
    assert all(hit is many[hit["id"]] for hit in limited)
    assert [hit["id"] for hit in fuzzy_search("apple", many, key="name", limit=50)] == list(
        range(12)
    )


def test_fuzzy_match_unique_and_none():
    first = {"ref": "apple", "id": 1}
    second = {"ref": "apples", "id": 2}
    other = {"ref": "banana", "id": 3}
    assert fuzzy_match("apple", [second, first, other]) is first
    assert fuzzy_match("apple", [second], threshold=91) is None
    assert fuzzy_match("zzzzzz", [first, second, other]) is None
    assert fuzzy_match("apple", []) is None
    assert fuzzy_match("apple", ["apple", "apples", "APPLEs"]) == "apple"


def test_fuzzy_match_keys_nfkc_and_signature():
    rows = [{"name": "apples", "id": 1}, {"name": "apple", "id": 2}]
    assert fuzzy_match("apple", rows, key="name") is rows[1]

    records = [SimpleNamespace(label="apple"), SimpleNamespace(label="banana")]
    assert fuzzy_match("apple", records, key=lambda item: item.label) is records[0]

    umlaut = {"text": "Straße", "id": 4}
    assert fuzzy_match("STRASSE", [umlaut], threshold=100) is umlaut
    fullwidth = {"text": "ＡＰＰＬＥ"}
    assert fuzzy_match("apple", [fullwidth], threshold=100) is fullwidth

    _expect_raises(TypeError, fuzzy_search, "apple", ["apple"], "text")
    _expect_raises(TypeError, fuzzy_match, "apple", ["apple"], "text")
    _expect_raises(TypeError, fuzzy_match, "apple", ["apple"], limit=1)


def test_fuzzy_match_tie_raises():
    _expect_raises(ValueError, fuzzy_match, "apple", ["APPLE", "apple"])
    _expect_raises(ValueError, fuzzy_match, "strasse", ["Straße", "STRASSE"])
    rows = [
        {"name": "apple", "id": 1},
        {"name": "ＡＰＰＬＥ", "id": 2},
        {"name": "apples", "id": 3},
    ]
    _expect_raises(ValueError, fuzzy_match, "apple", rows, key="name", threshold=80)


def test_parse_json_fenced_and_first():
    text = '说明在下面：\n```json\n{"name": "苹果", "items": [1, 2], "ok": true}\n```\n结束'
    assert parse_text(text, "json") == {"name": "苹果", "items": [1, 2], "ok": True}
    first = '前文 [1, {"k": "v"}] 后文 {"later": true}'
    assert parse_text(first, "json") == [1, {"k": "v"}]
    fenced = "```\n[true, false, null]\n```"
    assert parse_text(fenced, "json") == [True, False, None]
    assert parse_text('噪声 {} 然后 {"ignored": 1}', "json") == {}


def test_parse_json_single_quotes_and_trailing_commas():
    text = "结果：```json\n{'name': '张三', 'items': [1, 2,], 'ok': true,}\n```"
    assert parse_text(text, "json") == {"name": "张三", "items": [1, 2], "ok": True}
    inline = "{'a': 1, 'b': {'c': 2,},}"
    assert parse_text(inline, "json") == {"a": 1, "b": {"c": 2}}


def test_parse_json_skips_invalid_braces():
    assert parse_text('配置 {不是 JSON} 后面才是 {"ok": true}', "json") == {"ok": True}
    assert parse_text('破碎 { "broken": } 然后 [1, 2]', "json") == [1, 2]


def test_parse_json_strings_with_brackets_and_escapes():
    text = (
        '日志前缀 '
        '{"note": "包含 } ] { [ 和 \\"引号\\" 及 \\\\ 反斜杠", "ok": true}'
        ' 后缀'
    )
    expected = {"note": '包含 } ] { [ 和 "引号" 及 \\ 反斜杠', "ok": True}
    assert parse_text(text, "json") == expected


def test_parse_json_invalid_brackets_terminate():
    broken = ("{[}" * 64) + "not json" + ("]}" * 8)
    _expect_raises(ValueError, parse_text, broken, "json")
    nested = ("{" * 64) + "bad" + ("]" * 64)
    _expect_raises(ValueError, parse_text, nested, "json")
    unclosed = ("[" * 256) + "bad"
    _expect_raises(ValueError, parse_text, unclosed, "json")


def test_parse_json_invalid_raises():
    for text in ["", "没有结构化数据", '{"a": }', "{'a': 1", "42"]:
        _expect_raises(ValueError, parse_text, text, "json")


def test_parse_json_fenced_priority_and_noise():
    cases = [
        (
            '说明 [可选]：\n```json\n{"source": "fence", "items": [1, 2]}\n```',
            {"source": "fence", "items": [1, 2]},
        ),
        (
            '说明 { 未闭合\n```JSON\n{"ok": true}\n```',
            {"ok": True},
        ),
        (
            '```python\nconst fake = "[1, 2]";\n```\n```json\n{"ok": true}\n```',
            {"ok": True},
        ),
        (
            '~~~json\n{"tilde": true}\n~~~',
            {"tilde": True},
        ),
        (
            '```json\n{"bad": }\n```\n正文\n```json\n{"ok": [1, 2]}\n```',
            {"ok": [1, 2]},
        ),
        (
            '```json\r\n{"crlf": true}\r\n```',
            {"crlf": True},
        ),
        (
            '```json\n{"text": "包含 } ] { 和 \\"引号\\"", "ok": true}\n```',
            {"text": '包含 } ] { 和 "引号"', "ok": True},
        ),
    ]
    for text, expected in cases:
        actual = parse_text(text, "json")
        assert actual == expected, (text, actual)


def test_parse_json_fence_invalid_boundaries():
    bad_texts = [
        "",
        "   \n\t",
        "纯文本",
        "42",
        "true",
        "null",
        '"text"',
        "```json\n42\n```",
        '```json\n{"ok": }\n```',
        '```json\n{"ok": true\n```',
    ]
    for text in bad_texts:
        _expect_raises(ValueError, parse_text, text, "json")
    for value in (None, 123, b"{}", [], {}):
        _expect_raises(ValueError, parse_text, value, "json")
    bad_kinds = ("", "yaml", "JSON", "Table", " json", "json\n", None, 1)
    for kind in bad_kinds:
        _expect_raises(ValueError, parse_text, "{}", kind)


def test_parse_date_chinese_and_iso():
    chinese = parse_text("发布：2024年3月5日 生效", "date")
    assert chinese == dt.date(2024, 3, 5)
    assert type(chinese) is dt.date
    assert parse_text("2024年02月29日", "date") == dt.date(2024, 2, 29)

    iso = parse_text("时间 2024-03-05T12:30:45+08:00 记录", "date")
    assert iso == dt.date(2024, 3, 5)
    assert type(iso) is dt.date
    assert parse_text("2024-03-05 12:30:45", "date") == dt.date(2024, 3, 5)
    assert parse_text("2024-12-31T23:59:59Z", "date") == dt.date(2024, 12, 31)


def test_parse_date_with_other_numbers():
    text = "订单123 发布2024年3月5日 价格42元"
    chinese = parse_text(text, "date")
    assert chinese == dt.date(2024, 3, 5)
    assert type(chinese) is dt.date
    iso = parse_text("订单123 发布2024-03-05 价格42元", "date")
    assert iso == dt.date(2024, 3, 5)
    assert parse_text("版本9 2024年02月29日 数量007", "date") == dt.date(2024, 2, 29)


def test_parse_date_invalid_raises():
    bad = ["", "没有日期", "2023年2月29日", "2024年2月30日", "2024年13月1日"]
    bad += ["2024-13-01", "2024-02-30"]
    for text in bad:
        _expect_raises(ValueError, parse_text, text, "date")


def test_parse_number_decimal():
    amount = parse_text("金额：1,234.50 元", "number")
    assert type(amount) is Decimal
    assert amount == Decimal("1234.50")
    assert parse_text("合计 12,345,678.90 元", "number") == Decimal("12345678.90")
    precise = parse_text("数值 1,234.12345678901234567890", "number")
    assert precise == Decimal("1234.12345678901234567890")
    assert parse_text("余额 -1,234.5 元", "number") == Decimal("-1234.5")
    assert parse_text("数量 42", "number") == Decimal("42")
    assert parse_text("折扣 0.75", "number") == Decimal("0.75")


def test_parse_number_invalid_raises():
    for text in ["", "没有数字", "价格待定"]:
        _expect_raises(ValueError, parse_text, text, "number")


def test_parse_table_markdown():
    text = (
        "结果如下：\n"
        "| 名称 | 数量 | 备注 |\n"
        "| :--- | ---: | :---: |\n"
        "| 苹果 | 3 | 红色 |\n"
        "| 香蕉 | 5 |   |\n"
        "\n后续说明"
    )
    rows = parse_text(text, "table")
    assert rows == [
        {"名称": "苹果", "数量": "3", "备注": "红色"},
        {"名称": "香蕉", "数量": "5", "备注": ""},
    ]
    assert all(type(row) is dict for row in rows)

    no_edges = "名称 | 数量\n--- | ---\n苹果 | 3\n"
    assert parse_text(no_edges, "table") == [{"名称": "苹果", "数量": "3"}]


def test_parse_table_duplicate_headers_raise():
    exact = "| 名称 | 名称 |\n| --- | --- |\n| 苹果 | 香蕉 |\n"
    _expect_raises(ValueError, parse_text, exact, "table")
    spaced = "| 名称 |  名称  |\n| --- | --- |\n| 苹果 | 香蕉 |\n"
    _expect_raises(ValueError, parse_text, spaced, "table")


def test_parse_table_invalid_raises():
    bad = ["", "没有表格", "| 名称 | 数量 |\n| 苹果 | 3 |", "| a | b |\n| --- | abc |\n| 1 | 2 |"]
    for text in bad:
        _expect_raises(ValueError, parse_text, text, "table")


def test_parse_table_inline_and_boundaries():
    text = (
        "结果如下：\n"
        "| 名称 | 数量 | 备注 |\n"
        "| :--- | ---: | :---: |\n"
        "| **苹果** | 3 | [红色](https://example.test/red) |\n"
        "| 香蕉 | 5 |   |\n"
        "| 空 | 0 | x \\| y |\n"
    )
    rows = parse_text(text, "table")
    assert rows == [
        {"名称": "苹果", "数量": "3", "备注": "[红色](https://example.test/red)"},
        {"名称": "香蕉", "数量": "5", "备注": ""},
        {"名称": "空", "数量": "0", "备注": "x | y"},
    ], rows
    no_edges = "名称 | 数量\n--- | ---\n苹果 | 3\n"
    assert parse_text(no_edges, "table") == [{"名称": "苹果", "数量": "3"}]
    bad_tables = [
        "| a | b |\n| --- | --- |\n| 1 | 2 | 3 |\n",
        "| a | b |\n| --- | --- |\n| 1 |\n",
        "| a | a |\n| --- | --- |\n| 1 | 2 |\n",
        "| a | b |\n| --- |\n| 1 | 2 |\n",
        "```\n| a | b |\n| --- | --- |\n| 1 | 2 |\n```",
        "",
    ]
    for bad in bad_tables:
        _expect_raises(ValueError, parse_text, bad, "table")


def test_parse_table_links_preserve_targets():
    text = (
        "| 案例 | 内容 |\n"
        "| --- | --- |\n"
        "| 同锚文本 A | [官网](https://example.com/a) |\n"
        "| 同锚文本 B | [官网](https://example.com/b) |\n"
        "| 多链接混合 | 前 [甲](https://a.test/x) 中 [乙](https://b.test/y) 后 |\n"
        "| 嵌套强调 | [**粗体** 与 *斜体*](https://example.test/em) |\n"
        "| 普通文本 | 纯文本保持原样 |\n"
        "| 转义竖线 | x \\| y |\n"
        "| 目标括号 | [括号](https://example.test/a_(b)) |\n"
        '| 可选标题 | [标题](https://example.test/t "示例 \\"标题\\"") |\n'
    )
    rows = parse_text(text, "table")
    assert rows == [
        {"案例": "同锚文本 A", "内容": "[官网](https://example.com/a)"},
        {"案例": "同锚文本 B", "内容": "[官网](https://example.com/b)"},
        {"案例": "多链接混合", "内容": "前 [甲](https://a.test/x) 中 [乙](https://b.test/y) 后"},
        {"案例": "嵌套强调", "内容": "[粗体 与 斜体](https://example.test/em)"},
        {"案例": "普通文本", "内容": "纯文本保持原样"},
        {"案例": "转义竖线", "内容": "x | y"},
        {"案例": "目标括号", "内容": "[括号](<https://example.test/a_(b)>)"},
        {"案例": "可选标题", "内容": '[标题](https://example.test/t "示例 \\"标题\\"")'},
    ], rows


def test_parse_text_invalid_kind():
    _expect_raises(ValueError, parse_text, "{}", "yaml")
    _expect_raises(ValueError, parse_text, "{}", "")


def test_polars_group_by():
    frame = pl.DataFrame(
        {
            "region": ["华东", "华北", "华东", "华南", "华北"],
            "amount": [10, 20, 5, 7, 13],
        }
    )
    grouped = (
        frame.group_by("region")
        .agg(pl.col("amount").sum().alias("total"), pl.len().alias("count"))
        .sort("total")
    )
    assert grouped.to_dicts() == [
        {"region": "华南", "total": 7, "count": 1},
        {"region": "华东", "total": 15, "count": 2},
        {"region": "华北", "total": 33, "count": 2},
    ]


def test_rapidfuzz_backend():
    assert rapidfuzz.__version__
    assert fuzz.WRatio("apple", "apple") == 100
    assert fuzz.WRatio("apple", "apples") > 70
    items = ["axxxx", "apples", "apple", "appl"]
    hits = fuzzy_search("apple", items)
    assert hits[0] == "apple"
    assert "axxxx" not in hits
    assert "apples" in hits and "appl" in hits


def _read_shared_strings(archive):
    if "xl/sharedStrings.xml" not in archive.namelist():
        return []
    root = ET.fromstring(archive.read("xl/sharedStrings.xml"))
    return [
        "".join(node.text or "" for node in item.iter() if node.tag.endswith("}t"))
        for item in root
    ]


def _read_xlsx_cells(archive):
    shared = _read_shared_strings(archive)
    root = ET.fromstring(archive.read("xl/worksheets/sheet1.xml"))
    cells = {}
    for cell in root.iter():
        if not cell.tag.endswith("}c"):
            continue
        value = next((child for child in cell if child.tag.endswith("}v")), None)
        raw = "" if value is None or value.text is None else value.text
        cells[cell.attrib["r"]] = shared[int(raw)] if cell.attrib.get("t") == "s" else raw
    return cells


def test_xlsxwriter_export():
    rows = [
        ["区域", "总额", "笔数"],
        ["华东", 15, 2],
        ["华北", 33, 2],
        ["华南", 7, 1],
    ]
    with tempfile.TemporaryDirectory() as tmp:
        path = Path(tmp) / "grouped.xlsx"
        workbook = xlsxwriter.Workbook(str(path))
        sheet = workbook.add_worksheet("分组")
        for row_index, row in enumerate(rows):
            sheet.write_row(row_index, 0, row)
        workbook.close()

        assert path.read_bytes()[:2] == b"PK"
        with zipfile.ZipFile(path) as archive:
            assert archive.testzip() is None
            assert "分组" in archive.read("xl/workbook.xml").decode("utf-8")
            cells = _read_xlsx_cells(archive)
        expected = {
            "A1": "区域",
            "B1": "总额",
            "C1": "笔数",
            "A2": "华东",
            "B2": "15",
            "C2": "2",
            "A3": "华北",
            "B3": "33",
            "C3": "2",
            "A4": "华南",
            "B4": "7",
            "C4": "1",
        }
        assert cells == expected


TESTS = (
    ("fuzzy_search 默认与空结果", test_fuzzy_search_defaults_and_objects),
    ("fuzzy_search Mapping 默认字段", test_fuzzy_search_default_mapping_fields),
    ("fuzzy_search 字段名与函数 key", test_fuzzy_search_key_field_and_callable),
    ("fuzzy_search NFKC 与 casefold", test_fuzzy_search_nfkc_casefold),
    ("fuzzy_search 阈值、顺序与 limit", test_fuzzy_search_threshold_order_and_limit),
    ("fuzzy_match 唯一最高与无命中", test_fuzzy_match_unique_and_none),
    ("fuzzy_match key、归一化与签名", test_fuzzy_match_keys_nfkc_and_signature),
    ("fuzzy_match 最高同分报错", test_fuzzy_match_tie_raises),
    ("parse_text JSON 围栏与首个容器", test_parse_json_fenced_and_first),
    ("parse_text JSON 单引号与尾逗号", test_parse_json_single_quotes_and_trailing_commas),
    ("parse_text JSON 跳过无效括号", test_parse_json_skips_invalid_braces),
    ("parse_text JSON 字符串括号与转义", test_parse_json_strings_with_brackets_and_escapes),
    ("parse_text JSON 多重无效括号不挂起", test_parse_json_invalid_brackets_terminate),
    ("parse_text JSON 无效输入", test_parse_json_invalid_raises),
    ("parse_text JSON 围栏优先与噪声", test_parse_json_fenced_priority_and_noise),
    ("parse_text JSON 围栏非法边界", test_parse_json_fence_invalid_boundaries),
    ("parse_text 中文与 ISO 日期", test_parse_date_chinese_and_iso),
    ("parse_text 日期混有其他数字", test_parse_date_with_other_numbers),
    ("parse_text 无效日期", test_parse_date_invalid_raises),
    ("parse_text 千分位 Decimal", test_parse_number_decimal),
    ("parse_text 无效数字", test_parse_number_invalid_raises),
    ("parse_text Markdown 表格", test_parse_table_markdown),
    ("parse_text 重复表头拒绝", test_parse_table_duplicate_headers_raise),
    ("parse_text 无效表格", test_parse_table_invalid_raises),
    ("parse_text 表格内联与列数边界", test_parse_table_inline_and_boundaries),
    ("parse_text 表格链接保留锚文本与目标", test_parse_table_links_preserve_targets),
    ("parse_text 无效 kind", test_parse_text_invalid_kind),
    ("Polars 真实分组", test_polars_group_by),
    ("RapidFuzz 真实后端", test_rapidfuzz_backend),
    ("XlsxWriter 真实导出核验", test_xlsxwriter_export),
)


def main():
    for name, test in TESTS:
        try:
            test()
        except Exception as exc:
            raise AssertionError(f"{name} 失败：{exc}") from exc
    # Windows Runner 的重定向输出可能使用 CP1252。
    print(f"smoke-data: {len(TESTS)} passed")


if __name__ == "__main__":
    main()
