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
_YMD_SLASH_DOT = re.compile(
    r"(?<![\dA-Za-z])(\d{4})([./])(\d{1,2})\2(\d{1,2})(?![\dA-Za-z]|[./]\d)"
)
_MONTHS = {
    "january": 1,
    "jan": 1,
    "february": 2,
    "feb": 2,
    "march": 3,
    "mar": 3,
    "april": 4,
    "apr": 4,
    "may": 5,
    "june": 6,
    "jun": 6,
    "july": 7,
    "jul": 7,
    "august": 8,
    "aug": 8,
    "september": 9,
    "sept": 9,
    "sep": 9,
    "october": 10,
    "oct": 10,
    "november": 11,
    "nov": 11,
    "december": 12,
    "dec": 12,
}
_MONTH_PATTERN = "|".join(sorted(_MONTHS, key=len, reverse=True))
_DATE_EN = re.compile(
    rf"(?<![A-Za-z0-9])({_MONTH_PATTERN})\s+(\d{{1,2}})(?:\s*,\s*|\s+)(\d{{4}})(?![A-Za-z0-9])",
    re.IGNORECASE,
)
_NUMBER_TOKEN = re.compile(
    r"(?<![\dA-Za-z_.,])[+-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?(?![\dA-Za-z_.,])"
)


def _normalize_text(value):
    if not isinstance(value, str):
        raise TypeError("模糊匹配文本必须是字符串")
    return unicodedata.normalize("NFKC", value).casefold()


_DEFAULT_RECORD_FIELDS = ("title", "text", "ref")


def _value_fields(value):
    if isinstance(value, str):
        return [value]
    if isinstance(value, Mapping):
        fields = []
        for name in _DEFAULT_RECORD_FIELDS:
            if name in value and isinstance(value[name], str):
                fields.append(value[name])
        return fields
    return []


def _default_fields(item):
    fields = _value_fields(item)
    if fields:
        return fields
    raise TypeError("默认 key 仅支持字符串或含 title/text/ref 字符串字段的 Mapping")


def _key_value(item, key):
    if isinstance(key, str):
        if isinstance(item, Mapping):
            return item[key]
        return getattr(item, key)
    if callable(key):
        return key(item)
    raise TypeError("key 必须是字段名或函数")


def _record_entries(items, key):
    entries = []
    for item in items:
        fields = [_key_value(item, key)] if key is not None else _default_fields(item)
        entries.append((item, fields))
    return entries


def _mapping_entries(items, key):
    entries = []
    for name, value in items.items():
        if key is not None:
            fields = [_key_value(value, key)]
        else:
            fields = [name, *_value_fields(value)]
        entries.append((value, fields))
    return entries


def _entries(items, key):
    if isinstance(items, Mapping):
        if getattr(items, "__asg_search_result__", False):
            rows = items.get("results")
            return _record_entries(rows if isinstance(rows, list) else [], key)
        return _mapping_entries(items, key)
    return _record_entries(list(items), key)


def _rapidfuzz():
    from rapidfuzz import fuzz, process

    return fuzz, process


def _flatten_fields(entries):
    choices = []
    owners = []
    for index, (_, fields) in enumerate(entries):
        choices.extend(fields)
        owners.extend([index] * len(fields))
    return choices, owners


def _rank(query, items, key, threshold, limit):
    if limit is not None and limit < 0:
        raise ValueError("limit 必须是非负整数")
    fuzz, process = _rapidfuzz()

    def score(s1, s2, *, score_cutoff=None):
        if s1 == s2:
            return 100.0
        similarity = fuzz.WRatio(s1, s2, score_cutoff=score_cutoff)
        # 完整子串保留局部匹配分，超过 90 的阈值仍要求整体相似度达标。
        if s1 and s1 in s2 and (score_cutoff or 0) <= 90:
            return max(90.0, similarity)
        return similarity

    entries = _entries(items, key)
    choices, owners = _flatten_fields(entries)
    max_fields = max((len(fields) for _, fields in entries), default=1)
    field_limit = None if limit is None else limit * max_fields
    matches = process.extract(
        query,
        choices,
        scorer=score,
        processor=_normalize_text,
        limit=field_limit,
        score_cutoff=threshold,
    )
    ranked = []
    seen = set()
    for _, score, field_index in matches:
        candidate = owners[field_index]
        if candidate in seen:
            continue
        seen.add(candidate)
        ranked.append((score, entries[candidate][0]))
        if limit is not None and len(ranked) >= limit:
            break
    return ranked


def fuzzy_search(query, items, *, key=None, threshold=70, limit=10):
    """在本地按相似度降序筛选原对象，不调用网关。

    参数:
        query: 要匹配的查询字符串。
        items: 可迭代对象或映射；元素可为字符串或 Mapping。Mapping 记录默认
            匹配 title、text、ref 中存在的字符串字段（缺失或 None 忽略），
            映射输入另匹配外层键名，返回其中原始值。
        key: 可选字段名或取值函数；None 时字符串取自身，Mapping 记录取 title、
            text、ref 中存在的字符串字段（映射输入另含外层键名）；显式指定时
            只匹配该字段。
        threshold: 最低相似度分数（0-100），默认 70。
        limit: 最多返回条数，默认 10。

    返回:
        按相似度从高到低排列的原对象列表，同分保持输入顺序。
        规范化后完全相等按 100 分、作为完整子串出现至少按 90 分处理，
        完全相等优先于包含子串，长摘要也能命中完整标题。

    示例:
        print(fuzzy_search('keyboard', [{'title': 'Keyboard'}], key='title'))
        # 预期结果: [{'title': 'Keyboard'}]
    """
    return [item for _, item in _rank(query, items, key, threshold, limit)]


def fuzzy_match(query, items, *, key=None, threshold=70):
    """在本地返回唯一最高分的原对象，不调用网关。

    参数:
        query: 要匹配的查询字符串。
        items: 可迭代对象或映射；元素可为字符串或 Mapping。Mapping 记录默认
            匹配 title、text、ref 中存在的字符串字段（缺失或 None 忽略），
            映射输入另匹配外层键名，返回其中原始值。
        key: 可选字段名或取值函数；None 时字符串取自身，Mapping 记录取 title、
            text、ref 中存在的字符串字段（映射输入另含外层键名）；显式指定时
            只匹配该字段。
        threshold: 最低相似度分数（0-100），默认 70。

    返回:
        唯一最高分的原对象；无分数达到 threshold 时返回 None；
        规范化后完全相等按 100 分、作为完整子串出现至少按 90 分处理，
        完全相等优先于包含子串，长摘要也能命中完整标题；
        同等匹配最高分并列时抛出 ValueError，请改用 fuzzy_search 查看候选。

    示例:
        print(fuzzy_match('keyboard', [{'title': 'Keyboard'}], key='title'))
        # 预期结果: {'title': 'Keyboard'}
    """
    scored = _rank(query, items, key, threshold, 2)
    if not scored:
        return None
    if len(scored) > 1 and scored[0][0] == scored[1][0]:
        raise ValueError("模糊匹配最高分并列，请使用 fuzzy_search 查看候选")
    return scored[0][1]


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


def _markdown_blocks(text):
    import mistune

    source = text.replace("\r\n", "\n").replace("\r", "\n")
    if not source.endswith("\n"):
        source += "\n"
    state = mistune.BlockState()
    state.process(source)
    mistune.BlockParser().parse(state)
    return state.tokens


def _walk_tokens(tokens):
    for token in tokens:
        if not isinstance(token, Mapping):
            continue
        yield token
        children = token.get("children")
        if isinstance(children, list):
            yield from _walk_tokens(children)


def _fence_language(token):
    attrs = token.get("attrs")
    info = attrs.get("info") if isinstance(attrs, Mapping) else None
    parts = info.split(None, 1) if isinstance(info, str) else []
    return parts[0].casefold() if parts else ""


def _is_json_fence(token):
    language = _fence_language(token)
    return not language or language == "json"


def _is_fenced_code(token):
    return token.get("type") == "block_code" and token.get("style") == "fenced"


def _fenced_candidates(tokens):
    for token in _walk_tokens(tokens):
        if _is_fenced_code(token) and _is_json_fence(token):
            raw = token.get("raw")
            if isinstance(raw, str):
                yield from _json_candidates(raw)


def _block_text(tokens):
    parts = []
    for token in tokens:
        if not isinstance(token, Mapping) or token.get("type") == "block_code":
            continue
        children = token.get("children")
        if isinstance(children, list):
            parts.append(_block_text(children))
            continue
        value = token.get("text")
        if not isinstance(value, str):
            value = token.get("raw")
        if isinstance(value, str):
            parts.append(value)
    return "\n".join(parts)


def _parse_candidates(candidates):
    from json_repair import loads

    for candidate in candidates:
        try:
            value = loads(candidate, strict=True)
        except (TypeError, ValueError):
            continue
        if isinstance(value, (dict, list)):
            return value
    return None


def _parse_json(text):
    blocks = _markdown_blocks(text)
    value = _parse_candidates(_fenced_candidates(blocks))
    if value is not None:
        return value
    value = _parse_candidates(_json_candidates(_block_text(blocks)))
    if value is not None:
        return value
    raise ValueError("文本中没有有效的 JSON 对象或数组")


def _date_candidates(text):
    for match in _DATE_CN.finditer(text):
        year, month, day = (int(part) for part in match.groups())
        yield match.start(), year, month, day
    for match in _ISO_DATE.finditer(text):
        year, month, day = (int(part) for part in match.group(0).split("-"))
        yield match.start(), year, month, day
    for match in _YMD_SLASH_DOT.finditer(text):
        yield match.start(), int(match.group(1)), int(match.group(3)), int(match.group(4))
    for match in _DATE_EN.finditer(text):
        month = _MONTHS[match.group(1).casefold()]
        yield match.start(), int(match.group(3)), month, int(match.group(2))


def _parse_date(text):
    from dateutil.parser import parse

    candidates = list(_date_candidates(text))
    if not candidates:
        raise ValueError(f"无法解析日期：{text!r}")
    _, year, month, day = min(candidates, key=lambda item: item[0])
    try:
        return parse(f"{year:04d}-{month:02d}-{day:02d}").date()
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


def _ast_link(text, attrs):
    url = attrs.get("url", "")
    if "(" in url or ")" in url:
        url = f"<{url}>"
    title = attrs.get("title")
    if title:
        escaped = title.replace("\\", "\\\\").replace('"', '\\"')
        return f'[{text}]({url} "{escaped}")'
    return f"[{text}]({url})"


def _ast_text(node):
    if not isinstance(node, dict):
        return ""
    children = node.get("children")
    if isinstance(children, list):
        text = "".join(_ast_text(child) for child in children)
        if node.get("type") == "link":
            return _ast_link(text, node.get("attrs") or {})
        return text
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
    r"""从文本提取 JSON、日期、数字或 Markdown 表格。

    参数:
        text: 待解析的字符串。
        kind: 目标类型，必须是 "json"、"date"、"number" 或 "table"。
            json 返回对象或数组；
            date 提取日期并返回 datetime.date，支持年月日、ISO 日期、英文月份及年月日顺序的斜线或点号分隔格式。
            number 提取首个数字并返回 Decimal，不进行单位换算。
            table 提取 Markdown 表格并返回字典列表，要求包含表头和分隔行，单元格值均为字符串，保留 Markdown 链接。

    返回:
        解析结果；text 不是字符串、kind 不支持或无法解析时抛出 ValueError。

    示例:
        text = "| 名称 | 链接 |\n| --- | --- |\n| 苹果 | [官网](https://example.com) |"
        print(parse_text(text, "table"))
        # 预期结果: [{'名称': '苹果', '链接': '[官网](https://example.com)'}]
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
