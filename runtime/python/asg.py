"""Agent Search Gateway 的 Python 原子函数。

一次调用对应一次同步桥接，参数与返回值使用 JSON 原生类型；
普通失败抛出 RuntimeError，带稳定错误码时抛出其子类 AsgError（可用 .code 读取）。
"""

from collections.abc import Mapping
import os
import re
from _asg_bootstrap import AsgError, call as _call
from asg_data import fuzzy_match, fuzzy_search, parse_text

__all__ = [
    "discover",
    "install",
    "search",
    "fetch",
    "resolve",
    "publish",
    "fuzzy_search",
    "fuzzy_match",
    "parse_text",
]


def _discover_params(query, tool, match, limit, repository, page, group_by, extra):
    """按显式关键字构造 discover 参数；缺省值不转发，tool=None 明确省略。"""
    params = {"query": query, **extra}
    if tool is not None:
        params["tool"] = tool
    if match != "fuzzy":
        params["match"] = match
    if limit != 10:
        params["limit"] = limit
    if repository is not False:
        params["repository"] = repository
    if page is not None:
        params["page"] = page
    if group_by is not None:
        params["group_by"] = group_by
    return params


def discover(
    query="", *, tool=None, match="fuzzy", limit=10, repository=False, page=None,
    group_by=None, **kwargs
):
    """发现本地或适配器仓库中的搜索、抓取与对象能力，不调用上游或执行包代码。

    参数:
        query: 可选字符串，最多 256 字符；省略或空字符串用于枚举。
        tool: 可选，"search"、"fetch"、"object" 或 None（不按工具过滤）。
            object 目录仅列当前宿主已加载插件声明的对象类型（不扫描未加载插件）；
            web@ / file@ 引用不依赖对象目录，可直接用 fetch 读取。
        match: "fuzzy"（默认，模糊匹配）、"exact" 或 "regex"。
        limit: 每页条数，整数范围 1-50，默认 10；省略 page 自动迭代时按该页宽
            逐页获取。
        repository: False（默认）只查本地能力目录；True 查所有已启用仓库；
            字符串查询指定名称的仓库。仓库记录额外含 repository、adapterId、
            version、packageSha256、verification、requires、installed、loaded。
            静态字段来自仓库索引，本地字段来自收据与宿主状态。
        page: 可选整数，从 1 开始的页码。省略时先返回第 1 页，直接迭代结果会
            保留查询、工具、匹配、页宽、仓库与聚合参数按需跨页遍历全部记录，
            break 立即停止且不预读下一页；显式 page 只读取并只迭代该指定页。
            先在筛选匹配排序去重后分页；空目录第 1 页返回空列表，越界时抛出
            AsgError（code 为 CAPABILITY_PAGE_OUT_OF_RANGE）。不创建搜索 ID
            或额外快照，每页重新读取当前目录/仓库索引。
        group_by: 可选，仅支持 repository 查询（True 或仓库名）且值为
            "adapter"：按 (repository, adapterId) 聚合，一个适配器占一条记录，
            capabilities 列出该适配器全部能力（即使查询只命中其中一项）。
            跨仓库同名不合并；先筛选匹配适配器再按适配器分页。聚合记录保留
            repository、adapterId、version、packageSha256、verification、requires、
            installed、loaded、available 等字段，可直接传给 install(record)。
            本地 discover 或 MCP 不支持该参数；默认不传时保持按能力返回。

    其他关键字参数会被严格拒绝。

    返回:
        dict：当前页结果对象，形如
        {"page", "page_size", "total", "total_pages", "results"}。
        支持 result["results"] 取当前页记录、result[0]、len(result)、bool(result)、
        切片与 json.dumps(result)；每条记录含 tool、sourceId、displayName、
        available、capability 及可选 description（仓库记录另含上述仓库/本地
        状态字段；group_by="adapter" 时每条记录为适配器记录，含 repository、
        adapterId、version、packageSha256、verification、requires、installed、
        loaded、available、capabilities，total 为匹配适配器数，每项能力含
        tool、sourceId、displayName、available、capability）。记录可继续传给
        search(engines=...)/(categories=...) 与 install(record)；聚合适配器记录
        可直接 install(record)。把整个分页结果传给 search 时只使用当前页记录，
        不会自动跨页扩大来源。available 是布尔值；tool="search" 时 capability
        含 category、requiresQuery；tool="fetch" 时 capability 含 name；
        tool="object" 时 capability 含 type、searchable 及可选 description、
        aliases、refSyntax、examples。对象业务别名只用于发现，不能替代引用或安装 ID。
        本地 object 仅列已加载插件声明的类型，web@ / file@ 引用可直接 fetch。
        仓库发现失败时抛出 RuntimeError，带稳定错误码时为
        AsgError（可用 .code 读取，例如 REPOSITORY_NOT_FOUND、
        REPOSITORY_UNAVAILABLE、REPOSITORY_INVALID）。

    示例:
        rows = discover("exa", tool="search", match="exact")
        print(rows["page"], rows["total"], rows["results"])
        if rows["page"] < rows["total_pages"]:
            page_two = discover("exa", tool="search", match="exact", page=2)
        for item in discover(repository=True, limit=50):
            print(item["adapterId"])
        for adapter in discover(repository=True, limit=20, group_by="adapter"):
            print(adapter["repository"], adapter["adapterId"], len(adapter["capabilities"]))
    """
    params = _discover_params(query, tool, match, limit, repository, page, group_by, kwargs)
    explicit_page = "page" in params
    base_params = {key: value for key, value in params.items() if key != "page"}
    return _wrap_discover_result(
        _call("discover", params),
        explicit_page=explicit_page,
        params=base_params,
    )


def _install_target(target):
    """只接受精确字符串或映射；映射仅投影 repository/adapterId/packageSha256。"""
    if isinstance(target, str):
        return target
    if isinstance(target, _DiscoverResult):
        raise TypeError("install 的 target 必须是单个发现记录，不能传 discover 分页结果对象")
    if isinstance(target, Mapping):
        keys = ("repository", "adapterId", "packageSha256")
        return {key: target[key] for key in keys if key in target}
    raise TypeError("install 的 target 必须是字符串或 collections.abc.Mapping")


def install(target):
    """安装适配器并加载到当前宿主。已安装相同版本时自动复用，无需重复下载。

    参数:
        target: 精确字符串 "[repository:]adapterId"（省略仓库为 official，禁止
            模糊匹配、别名或搜索源 ID），或 discover(..., repository=...) 返回的
            发现记录；映射只读取并转发 repository、adapterId、packageSha256，
            其余字段忽略。字段缺失或类型错误会被严格拒绝。

    返回:
        dict：安装确认，含 id、repository、version、packageSha256、installed、
        loaded、availability、changed，以及可选 missing 对象
        {"commands": [...], "credentials": [...], "configuration": [...]}。
        availability 为字符串："full" 全部可用，"partial" 部分可用，"none" 均不可用。
        请显式比较；部分可用时用 discover 查看各项能力。缺少外部条件不抛错。
        安装或加载失败时抛出 RuntimeError，
        带稳定错误码时为 AsgError（可用 .code 读取）。
    """
    return _call("install", {"target": _install_target(target)})


def _search_source_id(record):
    """提取 search 发现记录的 sourceId 字段。"""
    return record.get("sourceId")


def _search_category(record):
    """提取 search 发现记录的 capability.category 字段。"""
    capability = record.get("capability")
    return capability.get("category") if isinstance(capability, Mapping) else None


def _search_item(item, label, get):
    """将 search 列表项转换为字符串：发现记录须为 tool=search 并只提取目标字段。"""
    if isinstance(item, str):
        return item
    if not isinstance(item, Mapping):
        raise TypeError(f"search 的 {label} 项必须是字符串或 collections.abc.Mapping")
    if item.get("tool") != "search":
        raise ValueError(f"search 的 {label} 发现记录必须满足 tool 为 search")
    value = get(item)
    if not isinstance(value, str) or not value.strip():
        raise ValueError(f"search 的 {label} 发现记录缺少有效的 {label} 字段")
    return value


def _search_list(values, label, get):
    """转换 search 的列表参数：不修改原列表，非列表原样交给桥接校验。"""
    if isinstance(values, _DiscoverResult):
        values = values._rows()
    if not isinstance(values, list):
        return values
    return [_search_item(item, label, get) for item in values]


_URL_SCHEME = re.compile(r"^[A-Za-z][A-Za-z0-9+.-]*:")

_SEARCH_FIELDS = (
    "ref",
    "title",
    "url",
    "text",
    "sources",
    "engines",
    "score",
    "published_at",
    "range",
    "version",
    "key",
    "image_url",
    "thumbnail_url",
    "resolution",
    "image_format",
    "image_source",
)
_SEARCH_CANDIDATE_KEYS = frozenset((
    "ref",
    "title",
    "url",
    "text",
    "sources",
    "engines",
    "score",
    "published_at",
    "version",
    "key",
))


def _is_complete_candidate(value):
    """判断 Mapping 是否为完整 search 候选（固定公开字段齐全，允许可选 range/图片字段）。"""
    return isinstance(value, Mapping) and all(key in value for key in _SEARCH_CANDIDATE_KEYS)


def _validated_version(value, label):
    """校验对象版本为非空白字符串。"""
    if not isinstance(value, str):
        raise TypeError(f"{label} 的 version 必须是字符串")
    if not value.strip():
        raise ValueError(f"{label} 的 version 不能为空")
    return value


def _validated_fields(value):
    """校验 search 的 fields 为非空且仅含允许字段的字符串列表，保留请求顺序去重。"""
    if not isinstance(value, list):
        raise TypeError("search 的 fields 必须是非空字符串列表")
    if not value:
        raise ValueError("search 的 fields 不能为空")
    fields = []
    seen = set()
    for item in value:
        if not isinstance(item, str):
            raise TypeError("search 的 fields 字段名必须是字符串")
        if not item.strip():
            raise ValueError("search 的 fields 字段名不能为空")
        if item not in _SEARCH_FIELDS:
            allowed = ", ".join(_SEARCH_FIELDS)
            raise ValueError(f"search 的 fields 包含未知字段：{item}；允许字段：{allowed}")
        if item not in seen:
            seen.add(item)
            fields.append(item)
    return tuple(fields)


def _project_reference(value, label):
    """从引用字符串或含 ref/version 的 Mapping 校验并投影 ref 与可选 version。

    完整 search 返回候选的 version=None 表示无版本，按未提供处理；显式输入的
    version=None 仍按原规则拒绝。
    """
    if isinstance(value, str):
        if not value.strip():
            raise ValueError(f"{label} 的引用不能为空")
        return {"ref": value}
    if not isinstance(value, Mapping):
        raise TypeError(f"{label} 必须是引用字符串或含 ref/version 的 Mapping")
    ref = value.get("ref")
    if not isinstance(ref, str):
        raise TypeError(f"{label} 的 ref 必须是字符串")
    if not ref.strip():
        raise ValueError(f"{label} 的 ref 不能为空")
    projected = {"ref": ref}
    if "version" in value:
        if not (value["version"] is None and _is_complete_candidate(value)):
            projected["version"] = _validated_version(value["version"], label)
    return projected


def _search_scope(value):
    """校验并投影 search 的 scope：仅保留 ref 与可选非空 version 字符串。"""
    return _project_reference(value, "search 的 scope")


def _search_params(query, kwargs):
    """构造 search 桥接参数：仅提取发现记录目标字段与 scope 的 ref/version，不推断其他参数。"""
    params = {"query": query, **kwargs}
    if "engines" in params:
        params["engines"] = _search_list(params["engines"], "sourceId", _search_source_id)
    if "categories" in params:
        params["categories"] = _search_list(params["categories"], "capability.category", _search_category)
    if "scope" in params:
        params["scope"] = _search_scope(params["scope"])
    return params


def _is_page_int(value, minimum=1):
    """判断分页字段是否为非布尔整数且不小于 minimum。"""
    return isinstance(value, int) and not isinstance(value, bool) and value >= minimum


def _project_row(row, fields):
    """按 fields 顺序从完整候选投影字段；缺失或未输出的字段得到 None。"""
    if fields is None or not isinstance(row, Mapping):
        return row
    return {field: row.get(field) for field in fields}


def _project_rows(rows, fields):
    """投影候选列表；fields 为 None 时保持桥接默认公开候选不变。"""
    if fields is None or not isinstance(rows, list):
        return rows
    return [_project_row(row, fields) for row in rows]


class _SearchResult(dict):
    """search 结果对象：映射保留分页元数据，列表操作针对当前页，迭代可按需跨页。"""

    __slots__ = ("_explicit_page", "_fields")
    __asg_search_result__ = True

    def __init__(self, payload, *, explicit_page=False, fields=None):
        if fields is not None and isinstance(payload.get("results"), list):
            payload = {**payload, "results": _project_rows(payload["results"], fields)}
        super().__init__(payload)
        self._explicit_page = bool(explicit_page)
        self._fields = fields

    def _rows(self):
        rows = dict.get(self, "results")
        return rows if isinstance(rows, list) else []

    def __getitem__(self, key):
        if isinstance(key, (int, slice)):
            return self._rows()[key]
        return dict.__getitem__(self, key)

    def __len__(self):
        return len(self._rows())

    def __bool__(self):
        return bool(self._rows())

    def __iter__(self):
        return self._iter_pages()

    def _iter_pages(self):
        for row in self._rows():
            yield row
        if self._explicit_page:
            return
        search_id = dict.get(self, "search_id")
        page = dict.get(self, "page")
        total_pages = dict.get(self, "total_pages")
        if not isinstance(search_id, str) or not search_id:
            return
        if not _is_page_int(page) or not _is_page_int(total_pages, 0):
            return
        while page < total_pages:
            next_page = page + 1
            payload = _call("search", {"query": search_id, "page": next_page})
            if isinstance(payload, Mapping) and isinstance(payload.get("results"), list):
                rows = payload["results"]
                next_total = payload.get("total_pages")
                if _is_page_int(next_total, 0):
                    total_pages = next_total
                page = next_page
                for row in _project_rows(rows, self._fields):
                    yield row
            elif isinstance(payload, list):
                page = next_page
                for row in _project_rows(payload, self._fields):
                    yield row
            else:
                return


def _wrap_search_result(payload, explicit_page=False, fields=None):
    """将带 results 的分页响应包装为可迭代结果；旧版列表按同一 fields 投影。"""
    if isinstance(payload, Mapping) and isinstance(payload.get("results"), list):
        return _SearchResult(payload, explicit_page=explicit_page, fields=fields)
    if isinstance(payload, list) and fields is not None:
        return _project_rows(payload, fields)
    return payload


class _DiscoverResult(dict):
    """discover 结果对象：映射保留分页元数据，列表操作针对当前页，迭代可按需跨页。"""

    __slots__ = ("_explicit_page", "_params")
    __asg_discover_result__ = True

    def __init__(self, payload, *, explicit_page=False, params=None):
        super().__init__(payload)
        self._explicit_page = bool(explicit_page)
        self._params = dict(params) if isinstance(params, Mapping) else {}

    def _rows(self):
        rows = dict.get(self, "results")
        return rows if isinstance(rows, list) else []

    def __getitem__(self, key):
        if isinstance(key, (int, slice)):
            return self._rows()[key]
        return dict.__getitem__(self, key)

    def __len__(self):
        return len(self._rows())

    def __bool__(self):
        return bool(self._rows())

    def __iter__(self):
        return self._iter_pages()

    def _next_payload(self, page):
        params = dict(self._params)
        params["page"] = page
        return _call("discover", params)

    def _iter_pages(self):
        for row in self._rows():
            yield row
        if self._explicit_page:
            return
        page = dict.get(self, "page")
        total_pages = dict.get(self, "total_pages")
        if not self._params or not _is_page_int(page) or not _is_page_int(total_pages, 0):
            return
        while page < total_pages:
            next_page = page + 1
            payload = self._next_payload(next_page)
            if isinstance(payload, Mapping) and isinstance(payload.get("results"), list):
                rows = payload["results"]
                next_total = payload.get("total_pages")
                if _is_page_int(next_total, 0):
                    total_pages = next_total
                page = next_page
                for row in rows:
                    yield row
            elif isinstance(payload, list):
                page = next_page
                for row in payload:
                    yield row
            else:
                return


def _wrap_discover_result(payload, explicit_page=False, params=None):
    """将带 results 的分页响应包装为可迭代结果；旧版列表与其它返回值原样保留。"""
    if isinstance(payload, Mapping) and isinstance(payload.get("results"), list):
        return _DiscoverResult(payload, explicit_page=explicit_page, params=params)
    return payload


def search(query, **kwargs):
    """执行一次搜索，返回可读取当前页并可按需跨页迭代的结果对象。

    参数:
        query: 必填非空白字符串。普通搜索为原始查询词；显式 page 翻页时为之前
            search 结果中的 search_id（7 天内有效）。
        engines: 可选非空列表；元素为来源 ID 字符串或 discover(tool="search")
            返回的搜索能力记录，记录中只提取 sourceId。字符串须非空白且不含逗号。
            必须传列表，不能直接传字符串（会报错并给出数组示例，如 engines=["exa"]）。
        categories: 可选非空列表；元素为类别名字符串或搜索能力记录，记录中只提取
            capability.category。字符串须非空白且不含逗号；只传 engines 不会推断 categories。
            必须传列表，不能直接传字符串（会报错并给出数组示例，如 categories=["general"]）。
        limit: 可选正整数（>=1），限制每页交付数量；直接迭代时按该数量逐页获取。
            旧写法 num_results 不是别名，会被拒绝并提示改用 limit。
        language: 可选字符串，语言代码（如 "en"、"zh-CN"）；省略时使用源默认值。
        safesearch: 可选字符串，安全搜索："0" 无、"1" 中、"2" 严。
        min_score: 可选数字（0-1），最低相关度分数；按最终展示分数过滤，缺失分数保留。
        recall_limit: 可选整数（1-1000），单个搜索源的召回目标；省略时使用源默认
            行为，是否可调及实际数量取决于源能力。
        fanout: 可选整数（1-4），轮换批次宽度，每批同时查询的 rotating 源数量，
            默认 1；不影响常驻与兜底源。
        match: 可选，仅支持 "fuzzy"：在正式目录中近似选择来源与类别，并为普通文本
            生成规范化变体；省略时按原规则精确选择。
        variants: 可选，最多三个非空字符串，作为额外上游查询；显式变体优先于
            自动规范化变体，可能产生额外上游费用。
        scope: 可选，对象引用字符串或含 ref 与可选 version 的 Mapping（如 resolve
            返回的对象）；仅提取 ref/version 并作为页内检索作用域转发，额外字段留在
            本地。ref 须为非空白字符串；完整 search 候选的 version=None 按未提供
            处理，显式 version 若提供须为非空白字符串。
        page: 可选正整数（>=1）；显式翻页时只接受 query=search_id 与 page（可另带
            本地展示参数 fields），不能同时传入 engines/categories/limit/language/
            safesearch/min_score/recall_limit/fanout/match/variants/scope/timeout_ms。
            返回该指定页，且默认只迭代该指定页，不自动续读其它页。
        fields: 可选本地展示字段投影，必须是非空字符串列表，不在桥接层发送，可与
            显式 page 组合。允许字段及顺序：ref、title、url、text、sources、engines、
            score、published_at、range、version、key、image_url、thumbnail_url、
            resolution、image_format、image_source。按请求顺序返回每行仅含所选字段；
            缺失字段（含被省略的 0–0 range 与图像专属字段）为 None。跨页按需迭代与
            显式 page 都保持同一投影；分页元数据完整保留。
        timeout_ms: 可选正整数（1-2147483647）。本次搜索的总时间预算（毫秒），默认使用网关配置。超时后返回已完成的结果。显式 page 时不能传入。

    其他关键字参数会被严格拒绝。

    返回:
        搜索结果对象：可按 result["results"] 取当前页候选列表，按
        result["search_id"] 等读取分页元数据（page、page_size、total、total_pages、
        partial：部分源失败/未完成或预算耗尽时为 True，完整结果与正常空命中为 False，
        翻页读取同一快照沿用该标记）；存在部分成功提示时顶层另含非空 "warnings"
        字符串数组，无提示时省略该键，首次、显式 page 与 fields 投影均保留。
        结果顶层另含 "answers"（直接回答）、
        "corrections"（拼写纠正）、"suggestions"（搜索建议）、"infoboxes"（信息框）
        四个列表：第一页携带本次来源已校验的展示元数据，未提供时为空数组 []；后续页
        不重复附加内容，四项均为 []。不暴露逐条展示、内部调度或诊断字段。支持
        rows[0]、len(rows)、bool(rows)、切片与 json.dumps(result)（序列化当前页及
        分页元数据）。直接 for row in search(...) 按需逐页迭代全部结果，每页数量由
        limit 控制；break 会立即停止且不预读下一页。翻页只按 search_id 继续读取已
        召回结果，不写入新查询；原始空结果、末页与过期异常不会静默重查。

        每项候选为扁平固定键的 dict：ref、title、url、text、sources、engines、score、
        published_at、version、key 始终存在；无值时为 None（sources/engines 始终是
        字符串数组，单来源也是数组，无 source_id）。sources 为真实网关来源 ID 稳定
        去重，engines 为底层引擎标签数组。网页 title/摘要从展示信息提取，不把标题拼入
        text；对象候选保留原 text。score 与展示的 fusionScore ?? score 一致；
        published_at 为展示日期或 None。range 仅在有效非零范围时保留，0–0 默认完全
        省略；图像专属字段 image_url、thumbnail_url、resolution、image_format、
        image_source 仅在存在时输出，普通网页可省略。显式 fields 选中缺失字段时为
        None。完整返回候选的 version 可为 None，可直接传给 fetch/resolve/scope。
        旧版无分页元数据的响应仍返回原列表。整次搜索失败时抛出 RuntimeError，
        带稳定错误码时为 AsgError（可用 .code 读取）。

    示例:
        for row in search("关键词", limit=5):
            print(row["ref"])
        # limit 是每页数量；直接迭代按需获取所有页，break 会停止且不预读。
        # 翻页使用 search_id（7 天内有效）；显式 page=2 只读取并迭代该页。

        for row in search("Python", fields=["title", "url"]):
            print(row["title"], row["url"])
        rows = search("Python", fields=["title", "url"])
        print(search(rows["search_id"], page=2, fields=["title", "url"]))

        rows = search("Python asyncio", limit=3)
        if rows:
            print(fetch(rows[0])["text"][:500])
    """
    fields_provided = "fields" in kwargs
    fields_value = kwargs.pop("fields", None)
    fields = _validated_fields(fields_value) if fields_provided else None
    params = _search_params(query, kwargs)
    explicit_page = "page" in params
    return _wrap_search_result(_call("search", params), explicit_page=explicit_page, fields=fields)


def _is_object_ref(ref):
    """判断字符串是否为对象引用：去首尾空白后非 URL scheme 且含非空命名空间与地址的 @。"""
    if isinstance(ref, Mapping):
        return True
    if not isinstance(ref, str):
        return False
    text = ref.strip()
    if _URL_SCHEME.match(text):
        return False
    at = text.find("@")
    return 0 < at < len(text) - 1


def _fetch_uses_resolve(ref, kwargs):
    """fetch 遇到对象引用、Mapping 或候选模糊匹配参数时复用 resolve 语义。"""
    if _is_object_ref(ref):
        return True
    return "match" in kwargs or "candidates" in kwargs


def _fetch_source(value):
    """校验 fetch 的 source：非空 sourceId 字符串或 tool=fetch 发现记录。"""
    if isinstance(value, str):
        if not value.strip():
            raise ValueError("fetch 的 source 不能为空")
        return value
    if isinstance(value, _DiscoverResult):
        raise TypeError("fetch 的 source 必须是 sourceId 字符串或单个抓取发现记录")
    if not isinstance(value, Mapping):
        raise TypeError("fetch 的 source 必须是字符串或 collections.abc.Mapping")
    if value.get("tool") != "fetch":
        raise ValueError("fetch 的 source 发现记录必须满足 tool 为 fetch")
    source_id = value.get("sourceId")
    if not isinstance(source_id, str) or not source_id.strip():
        raise ValueError("fetch 的 source 发现记录缺少有效的 sourceId 字段")
    return source_id


_FETCH_SAFE_INT_MAX = 2**53 - 1
_FETCH_MAX_CHARS_LIMIT = 200000
_FETCH_RENDER_MODES = ("auto", "always", "never")


def _fetch_bounded_int(value, label, minimum, maximum):
    """校验 fetch 的整数参数为非布尔整数且在闭区间内。"""
    if isinstance(value, bool) or not isinstance(value, int):
        raise TypeError(f"fetch 的 {label} 必须是整数")
    if not minimum <= value <= maximum:
        raise ValueError(f"fetch 的 {label} 必须是 {minimum}-{maximum} 的整数")
    return value


def _fetch_render(value):
    """校验 fetch 的 render 为 MCP 同款渲染策略字符串。"""
    if not isinstance(value, str):
        raise TypeError("fetch 的 render 必须是字符串")
    if value not in _FETCH_RENDER_MODES:
        raise ValueError("fetch 的 render 只能是 auto、always 或 never")
    return value


def _is_web_target(value):
    """判断 fetch/resolve 的目标是否为保留的 web@ 引用。"""
    ref = value.get("ref") if isinstance(value, Mapping) else value
    return isinstance(ref, str) and ref.startswith("web@")


def fetch(target, *, offset=0, max_chars=None, render=None, **kwargs):
    """按 target 抓取 URL 内容，或按 resolve 语义读取对象引用。

    普通 URL 自动按抓取规则选源，结果用 source 公开实际来源；web@ 引用（如
    web@https://... 或含该 ref 的候选映射）直达内置 Web 抓取，跳过 URL 插件
    与原生源，并拒绝 source 覆盖。

    参数:
        target: 必填。普通 http/https 等带 scheme 的 URL 字符串（即使包含 @）走
            抓取路径；对象引用（如 book@123、ns@addr、web@URL）、含 ref/version
            的 Mapping（如 search 候选 rows[0]），或传入 match/candidates 时走
            resolve 语义，参数与返回值同 resolve。可位置传入或写 target=；旧
            url= 不保留别名。
        source: 可选，仅普通 URL 抓取有效；指定优先抓取源。必须是非空 sourceId
            字符串，或 discover(tool="fetch") 返回的能力记录（只提取 sourceId，
            其他字段忽略）；其他类型记录、安装回执和 None 会被明确拒绝。省略时
            按 URL 自动选择；builtin:web 可显式指定。对象读取不接受 source。
        offset: 可选，普通 URL 与 web@ 引用有效；从 0 开始的 Unicode 码点偏移，
            默认 0，用于续读同一 URL 返回文本。必须是 0-9007199254740991 的安全
            整数。offset 对当次 URL 返回文本定位，没有 fetch_id、page 或持久化
            游标；页面更新可能移动位置。
        max_chars: 可选，普通 URL 与 web@ 引用有效；输出正文最大字符数，必须是
            1-200000 的整数，按 Unicode 码点截断；省略时使用网关默认上限。
        render: 可选，仅普通 URL 抓取有效；浏览器渲染策略，与 MCP 一致：
            "auto"（默认，正文为空或疑似 JS 时自动升级）、"always"（强制渲染）、
            "never"（不渲染）。省略时按 auto；对象读取不接受 render。
        version、match、candidates: 仅在对象读取路径有效，规则同 resolve；
            完整 search 候选的 version=None 按未提供处理，显式 version=None 仍拒绝。

    普通 URL 抓取接受 source、render、offset、max_chars；web@ 引用走 resolve，
    接受 offset、max_chars 并拒绝 source、render；其他对象读取不接受 source、
    render、offset、max_chars，其他未知关键字参数会被严格拒绝。内部桥接仍以
    url 字段传递普通 URL。

    返回:
        dict：URL 抓取返回后端抓取结果对象（含 ok=True 与 text 等字段）；发生
        回退且最终成功时额外含 errorCounts 映射（错误码 -> 次数），text 仍为
        纯正文；对象读取返回 resolve 结果。读取 file@ 引用仅返回文件元数据，不返回原始文件内容。
        普通 URL 与 web@ 结果可含 source（实际使用的来源 ID）、url、offset、
        next_offset 与 truncated：next_offset 是下一段起点，没有下一段（含已到
        末尾）时为 None，可直接传入下一次 offset。web@ 的 data 不重复携带与
        text 相同的网页正文。
        可选字段 links 包含关联对象映射，其值可直接传给 fetch() 或 resolve() 读取。
        示例（obj 是已读取的对象）:
            links = obj.get("links", {})
            if "price" in links:
                price = fetch(links["price"])
        失败时抛出 RuntimeError，带稳定错误码时为 AsgError（可用 .code 读取，例如 FETCH_SOURCE_INVALID）。

    示例:
        page = fetch("https://example.com", render="never", max_chars=650)
        print(page["source"], page["next_offset"])
        print(page["text"][:500])
        if page.get("next_offset") is not None:
            next_page = fetch("https://example.com", offset=page["next_offset"], max_chars=650)

        book = fetch("book@123")             # 对象引用 / Mapping 均走 resolve
        same = fetch(target="book@123")
        hit = fetch(rows[0])
        web = fetch("web@https://example.com/article", offset=0, max_chars=650)
        print(web["source"], web["next_offset"])  # web@ 直达内置 Web 抓取
        print(web["text"][:500])                  # 按需打印正文，避免重复输出 data 与 text
    """
    if "url" in kwargs:
        raise TypeError("fetch 的公开参数已改为 target，不支持 url 别名")
    if _fetch_uses_resolve(target, kwargs):
        if "source" in kwargs:
            raise ValueError("fetch 的对象读取不接受 source")
        if render is not None:
            raise ValueError("fetch 的对象读取不接受 render")
        if not _is_web_target(target) and (offset != 0 or max_chars is not None):
            raise ValueError("fetch 的 offset / max_chars 仅支持 web@ 引用")
        if offset != 0:
            kwargs["offset"] = offset
        if max_chars is not None:
            kwargs["max_chars"] = max_chars
        return resolve(target, **kwargs)
    params = {"url": target, **kwargs}
    if "source" in params:
        params["source"] = _fetch_source(params["source"])
    offset = _fetch_bounded_int(offset, "offset", 0, _FETCH_SAFE_INT_MAX)
    if offset:
        params["offset"] = offset
    if max_chars is not None:
        params["max_chars"] = _fetch_bounded_int(
            max_chars, "max_chars", 1, _FETCH_MAX_CHARS_LIMIT
        )
    if render is not None:
        params["render"] = _fetch_render(render)
    return _call("fetch", params)


def _resolve_ref(ref, kwargs):
    """从 ref 或含 ref/version 的 Mapping 提取引用并保留版本校验。"""
    if "version" in kwargs:
        kwargs["version"] = _validated_version(kwargs["version"], "resolve")
    projected = _project_reference(ref, "resolve")
    if "version" in projected:
        if "version" in kwargs and kwargs["version"] != projected["version"]:
            raise ValueError("resolve 的显式 version 与对象 version 冲突")
        kwargs.setdefault("version", projected["version"])
    return projected["ref"]


def _candidate_ref(item):
    if isinstance(item, Mapping):
        return item.get("ref")
    return getattr(item, "ref", None)


def _candidate_version(item):
    if isinstance(item, Mapping):
        return item.get("version")
    return getattr(item, "version", None)


def _is_search_result(value):
    """识别 search 分页结果对象，避免把当前页误当作关系映射。"""
    return isinstance(value, Mapping) and getattr(value, "__asg_search_result__", False)


def _candidate_items(candidates):
    if candidates is None or isinstance(candidates, (str, bytes)):
        raise ValueError("resolve 的 match='fuzzy' 需要候选列表或映射 candidates")
    try:
        if _is_search_result(candidates):
            items = list(dict.get(candidates, "results", []))
        elif isinstance(candidates, Mapping):
            items = list(candidates.values())
        else:
            items = list(candidates)
    except TypeError as exc:
        raise ValueError("resolve 的 match='fuzzy' 需要候选列表或映射 candidates") from exc
    if not items:
        raise ValueError("resolve 的 match='fuzzy' 需要非空候选列表或映射 candidates")
    return items


def _select_exact(ref, items):
    exact = [item for item in items if _candidate_ref(item) == ref]
    if not exact:
        return None
    version = _candidate_version(exact[0])
    for item in exact[1:]:
        if _candidate_version(item) != version:
            raise ValueError("resolve 的精确 ref 命中多个不同 version，请先用 fuzzy_search 查看候选")
    return exact[0]


def _select_candidate(ref, candidates):
    """按精确 ref 优先、模糊唯一最高分选择候选对象；映射候选保留关系键供模糊匹配。"""
    items = _candidate_items(candidates)
    exact = _select_exact(ref, items)
    if exact is not None:
        return exact
    source = (
        candidates
        if isinstance(candidates, Mapping) and not _is_search_result(candidates)
        else items
    )
    try:
        selected = fuzzy_match(ref, source)
    except ValueError as exc:
        raise ValueError("resolve 的候选存在歧义，请先用 fuzzy_search 查看匹配列表") from exc
    if selected is None:
        raise ValueError("resolve 未找到匹配候选，请先用 fuzzy_search 查看匹配列表")
    return selected


def _validate_resolve_continuation(ref, kwargs):
    """校验续读参数仅用于 web@ 引用且取值合法。"""
    if "offset" not in kwargs and "max_chars" not in kwargs:
        return
    if not isinstance(ref, str) or not ref.startswith("web@"):
        raise ValueError("resolve 的 offset / max_chars 仅支持 web@ 引用")
    if "offset" in kwargs:
        kwargs["offset"] = _fetch_bounded_int(kwargs["offset"], "offset", 0, _FETCH_SAFE_INT_MAX)
    if "max_chars" in kwargs:
        kwargs["max_chars"] = _fetch_bounded_int(
            kwargs["max_chars"], "max_chars", 1, _FETCH_MAX_CHARS_LIMIT
        )


def resolve(ref, **kwargs):
    """解析对象引用，返回重新读取的对象。

    web@ 引用（如 web@https://...）直达内置 Web 抓取，跳过 URL 插件与原生
    商业抓取，拒绝 source 覆盖；结果用 source 公开实际来源并支持续读参数。
    其他对象适配器保持原契约；普通 URL 请用 fetch()，由网关自动选源。

    参数:
        ref: 必填；非空白引用字符串，或含 ref 与可选 version 的 Mapping。
            可直接传入 search 候选、resolve 结果或 publish 返回值；从 Mapping
            只读取 ref 与 version，其余字段不发送给网关。完整 search 候选的
            version=None 表示无版本并按未提供处理；其他 Mapping 的 version=None
            仍按非法输入拒绝。
        version: 可选非空字符串；指定后必须与对象版本精确匹配。Mapping 中的
            version 会被沿用，若同时传入不同的显式 version 则抛出 ValueError。
        offset: 可选，仅 web@ 引用有效；规则同 fetch 的 offset（非负安全整数，
            按 Unicode 码点定位当次返回文本）。
        max_chars: 可选，仅 web@ 引用有效；规则同 fetch 的 max_chars
            （1-200000 的整数，按 Unicode 码点截断）。
        match: 可选，"exact"（默认规则）或 "fuzzy"；仅 "fuzzy" 启用候选匹配。
        candidates: match="fuzzy" 时必填的非空候选列表或映射，例如 search 返回的
            记录，或对象 links 关系映射。列表每项是含 ref、可选 text 和 version 的
            Mapping；映射每项的值是此类记录，关系键也可参与模糊匹配。匹配时精确
            ref 优先，否则取唯一最高分；无匹配或最高分并列抛出 ValueError，请先用
            fuzzy_search 查看候选。选定后只向网关发送其 ref 与 version；未启用
            match="fuzzy" 时传入 candidates 会被拒绝。

    其他关键字参数会被严格拒绝。

    返回:
        dict：对象结果，含 ok=True、ref、type、data、可选 version 与 text；读取 file@ 引用仅返回文件元数据，不返回原始文件内容。
        web@ 结果还可含 source（实际使用的内置来源 ID）、url、offset、
        next_offset 与 truncated；next_offset 为 None 表示没有下一段。web@ 的
        data 不重复携带与 text 相同的网页正文。
        可选字段 links 包含关联对象映射，其值可直接传给 fetch() 或 resolve() 读取。
        示例（obj 是已读取的对象）:
            links = obj.get("links", {})
            if "price" in links:
                price = fetch(links["price"])
        对象不存在或指定版本不匹配时抛出 RuntimeError，带稳定错误码时为 AsgError（可用 .code 读取，例如 OBJECT_NOT_FOUND、OBJECT_VERSION_MISMATCH）。

    示例:
        web = resolve("web@https://example.com/article", offset=0, max_chars=650)
        print(web["source"], web["next_offset"])
        print(web["text"][:500])
    """
    ref = _resolve_ref(ref, kwargs)
    has_candidates = "candidates" in kwargs
    candidates = kwargs.pop("candidates", None)
    match = kwargs.pop("match", None)
    if match not in (None, "exact", "fuzzy"):
        raise ValueError("resolve 的 match 只能是 exact 或 fuzzy")
    if match == "fuzzy":
        selected = _select_candidate(ref, candidates)
        ref = _resolve_ref(selected, kwargs)
    elif has_candidates:
        raise ValueError("resolve 仅在 match='fuzzy' 时接受 candidates")
    _validate_resolve_continuation(ref, kwargs)
    return _call("resolve", {"ref": ref, **kwargs})


def publish(path, **kwargs):
    """将当前工作目录内的文件发布为 file@sha256 引用，可跨调用使用。

    文件采用内容寻址，相同内容返回相同引用。文件大小受 fetch.max_bytes 限制。
    默认保留 7 天，存储总容量默认 4 GB，超过容量时可能提前清理，具体取决于网关配置。
    返回的引用可用于以图搜图等操作。fetch() 和 resolve() 仅返回文件元数据，不返回原始文件内容。
    跨调用需共用存储：各宿主需使用同一配置根与 download_dir；更换存储目录或使用不共享存储的宿主时可能无法读取。

    参数:
        path: 必填非空路径字符串或 os.PathLike（如 pathlib.Path）；bytes 按 UTF-8
            解码。仅允许 cwd 内的常规文件，cwd 外路径、符号链接和特殊文件会被拒绝；
            文件大小受 fetch.max_bytes 限制。

    不接受其他关键字参数。

    返回:
        dict：{"ref": "file@<64 位小写 SHA-256>"}；失败时抛出 RuntimeError，
        带稳定错误码时为 AsgError（可用 .code 读取）。该路径检查不是沙箱隔离。

    错误码:
        PUBLISH_NOT_FOUND: 源文件不存在。
        PUBLISH_OUTSIDE_CWD: 路径不在允许的工作目录内。
        PUBLISH_NOT_REGULAR_FILE: 目标不是工作目录内的常规文件（目录、符号链接、特殊文件等）。
        PUBLISH_TOO_LARGE: 文件超过 fetch.max_bytes 限制。
        PUBLISH_FAILED: 其他发布失败（如 I/O、存储写入失败或大小上限配置无效）。
    """
    return _call("publish", {"path": os.fsdecode(path), **kwargs})
