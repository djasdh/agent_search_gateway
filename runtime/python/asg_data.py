"""本地数据处理辅助：模糊匹配、文本解析。

第三方库均按需惰性导入，未使用对应功能时不要求安装。
"""

from collections.abc import Mapping
import io
import re
import tokenize
import unicodedata

__all__ = ["fuzzy_search", "fuzzy_match", "parse_text"]

_JSON_START = re.compile(r"[{\[]")
_JSON_OPEN = frozenset("{[")
_JSON_BRACKETS = frozenset("{}[]")
_JSON_PAIRS = {"{": "}", "[": "]"}
_DATE_CN = re.compile(r"(?<!\d)(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]")
_ISO_DATE = re.compile(r"(?<!\d)\d{4}-\d{2}-\d{2}(?!\d)")
_NUMBER_TOKEN = re.compile(
    r"(?<![\dA-Za-z_.,])[+-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?(?![\dA-Za-z_.,])"
)


def _normalize_text(value):
    if not isinstance(value, str):
        raise TypeError("模糊匹配文本必须是字符串")
    return unicodedata.normalize("NFKC", value).casefold()


def _default_value(item):
    if isinstance(item, str):
        return item
    if isinstance(item, Mapping):
        if "text" in item:
            return item["text"]
        if "ref" in item:
            return item["ref"]
    raise TypeError("默认 key 仅支持字符串或含 text/ref 的 Mapping")


def _key_value(item, key):
    if key is None:
        return _default_value(item)
    if isinstance(key, str):
        if isinstance(item, Mapping):
            return item[key]
        return getattr(item, key)
    if callable(key):
        return key(item)
    raise TypeError("key 必须是字段名或函数")


def _rapidfuzz():
    from rapidfuzz import fuzz, process

    return fuzz, process


def _rank(query, items, key, threshold, limit):
    fuzz, process = _rapidfuzz()
    items = list(items)
    choices = [_key_value(item, key) for item in items]
    matches = process.extract(
        query,
        choices,
        scorer=fuzz.WRatio,
        processor=_normalize_text,
        limit=limit,
        score_cutoff=threshold,
    )
    return items, matches


def fuzzy_search(query, items, *, key=None, threshold=70, limit=10):
    """在本地按相似度降序筛选原对象，不调用网关。

    参数:
        query: 要匹配的查询字符串。
        items: 可迭代对象，元素可为字符串或 Mapping；返回其中原始对象。
        key: 可选字段名或取值函数；None 时字符串取自身，Mapping 取 text 或 ref。
        threshold: 最低相似度分数（0-100），默认 70。
        limit: 最多返回条数，默认 10。

    返回:
        按相似度从高到低排列的原对象列表，同分保持输入顺序。
    """
    items, matches = _rank(query, items, key, threshold, limit)
    return [items[index] for _, _, index in matches]


def fuzzy_match(query, items, *, key=None, threshold=70):
    """在本地返回唯一最高分的原对象，不调用网关。

    参数:
        query: 要匹配的查询字符串。
        items: 可迭代对象，元素可为字符串或 Mapping；返回其中原始对象。
        key: 可选字段名或取值函数；None 时字符串取自身，Mapping 取 text 或 ref。
        threshold: 最低相似度分数（0-100），默认 70。

    返回:
        唯一最高分的原对象；无分数达到 threshold 时返回 None；
        最高分并列时抛出 ValueError，请改用 fuzzy_search 查看候选。
    """
    items, matches = _rank(query, items, key, threshold, 2)
    if not matches:
        return None
    if len(matches) > 1 and matches[0][1] == matches[1][1]:
        raise ValueError("模糊匹配最高分并列，请使用 fuzzy_search 查看候选")
    return items[matches[0][2]]


def _line_offsets(source):
    offsets = [0]
    for line in source.splitlines(True):
        offsets.append(offsets[-1] + len(line))
    return offsets


def _offset(offsets, position):
    row, col = position
    return offsets[row - 1] + col


def _pop_matched(stack, closing):
    if not stack:
        return None
    opening, opened = stack[-1]
    if _JSON_PAIRS.get(opening) != closing:
        stack.clear()
        return None
    stack.pop()
    return opened


def _token_candidate(token, stack, offsets, source):
    if token.type != tokenize.OP or token.string not in _JSON_BRACKETS:
        return None
    if token.string in _JSON_OPEN:
        stack.append((token.string, _offset(offsets, token.start)))
        return None
    opened = _pop_matched(stack, token.string)
    if opened is None or stack:
        return None
    return source[opened:_offset(offsets, token.end)]


def _json_candidates(text):
    match = _JSON_START.search(text)
    if match is None:
        return
    source = text[match.start():]
    offsets = _line_offsets(source)
    stack = []
    try:
        for token in tokenize.generate_tokens(io.StringIO(source).readline):
            candidate = _token_candidate(token, stack, offsets, source)
            if candidate is not None:
                yield candidate
    except (tokenize.TokenError, IndentationError):
        return


def _parse_json(text):
    from json_repair import loads

    for candidate in _json_candidates(text):
        try:
            value = loads(candidate, strict=True)
        except (TypeError, ValueError):
            continue
        if isinstance(value, (dict, list)):
            return value
    raise ValueError("文本中没有有效的 JSON 对象或数组")


def _normalize_chinese_date(match):
    year, month, day = (int(part) for part in match.groups())
    return f"{year:04d}-{month:02d}-{day:02d}"


def _parse_date(text):
    from dateutil.parser import parse

    normalized = _DATE_CN.sub(_normalize_chinese_date, text)
    match = _ISO_DATE.search(normalized)
    if match is None:
        raise ValueError(f"无法解析日期：{text!r}")
    try:
        return parse(match.group(0), fuzzy=True).date()
    except (OverflowError, TypeError, ValueError) as exc:
        raise ValueError(f"无法解析日期：{text!r}") from exc


def _parse_number(text):
    from babel.numbers import parse_decimal

    match = _NUMBER_TOKEN.search(text)
    if match is None:
        raise ValueError(f"无法解析数字：{text!r}")
    try:
        return parse_decimal(match.group(0), locale="en_US", strict=True)
    except (TypeError, ValueError) as exc:
        raise ValueError(f"无法解析数字：{text!r}") from exc


def _find_ast_node(nodes, kind):
    for node in nodes:
        if not isinstance(node, dict):
            continue
        if node.get("type") == kind:
            return node
        children = node.get("children")
        if isinstance(children, list):
            found = _find_ast_node(children, kind)
            if found is not None:
                return found
    return None


def _ast_text(node):
    if not isinstance(node, dict):
        return ""
    children = node.get("children")
    if isinstance(children, list):
        return "".join(_ast_text(child) for child in children)
    if node.get("type") == "text":
        return node.get("raw", "")
    return node.get("raw", "")


def _table_cells(node):
    children = node.get("children", [])
    return [_ast_text(cell).strip() for cell in children]


def _table_headers(children):
    head = next((node for node in children if node.get("type") == "table_head"), None)
    if head is None:
        raise ValueError("Markdown 表格缺少表头")
    headers = _table_cells(head)
    if not headers:
        raise ValueError("Markdown 表格表头为空")
    if len(set(headers)) != len(headers):
        raise ValueError("Markdown 表格表头存在重复列名")
    return headers


def _table_rows(children, headers):
    rows = []
    for body in children:
        if body.get("type") != "table_body":
            continue
        for row in body.get("children", []):
            cells = _table_cells(row)
            if len(cells) != len(headers):
                raise ValueError("Markdown 表格列数与表头不一致")
            rows.append(dict(zip(headers, cells)))
    return rows


def _parse_table(text):
    import mistune

    tokens = mistune.create_markdown(renderer="ast", plugins=["table"])(text)
    table = _find_ast_node(tokens, "table")
    if table is None:
        raise ValueError("文本中没有 Markdown 表格")
    children = table.get("children", [])
    headers = _table_headers(children)
    return _table_rows(children, headers)


def parse_text(text, kind):
    """从文本提取 JSON、日期、数字或 Markdown 表格。

    参数:
        text: 待解析的字符串。
        kind: 目标类型，必须是 "json"、"date"、"number" 或 "table"。
            json 返回对象或数组；date 返回 datetime.date；number 返回 Decimal；
            table 返回由 Markdown 表格得到的字典列表。

    返回:
        解析结果；text 不是字符串、kind 不支持或无法解析时抛出 ValueError。
    """
    if not isinstance(text, str):
        raise ValueError("text 必须是字符串")
    parsers = {
        "json": _parse_json,
        "date": _parse_date,
        "number": _parse_number,
        "table": _parse_table,
    }
    parser = parsers.get(kind) if isinstance(kind, str) else None
    if parser is None:
        raise ValueError(f"不支持的 kind：{kind!r}")
    return parser(text)
