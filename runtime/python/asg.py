"""Agent Search Gateway 的 Python 原子函数。

一次调用对应一次同步桥接，参数与返回值使用 JSON 原生类型；
普通失败抛出 RuntimeError，带稳定错误码时抛出其子类 AsgError（可用 .code 读取）。
"""

from collections.abc import Mapping
import os
from _asg_bootstrap import AsgError, call as _call

__all__ = ["discover", "search", "fetch", "resolve", "publish"]


def discover(query="", **kwargs):
    """发现能力：query 字符串（可选，最多 256 字符）；kwargs 可含 tool（search/fetch）、match（regex/exact/fuzzy）、limit（1-50）。"""
    return _call("discover", {"query": query, **kwargs})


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
    if not isinstance(values, list):
        return values
    return [_search_item(item, label, get) for item in values]


def _search_params(query, kwargs):
    """构造 search 桥接参数：仅对 engines、categories 提取发现记录目标字段，不推断其他参数。"""
    params = {"query": query, **kwargs}
    if "engines" in params:
        params["engines"] = _search_list(params["engines"], "sourceId", _search_source_id)
    if "categories" in params:
        params["categories"] = _search_list(params["categories"], "capability.category", _search_category)
    return params


def search(query, **kwargs):
    """搜索：query 非空字符串；engines/categories 可为字符串或 tool 为 search 的发现记录数组，记录仅提取 sourceId 与 capability.category；可选 limit（正整数）。"""
    return _call("search", _search_params(query, kwargs))


def fetch(url, **kwargs):
    """抓取：url 非空字符串；无其他合法参数。"""
    return _call("fetch", {"url": url, **kwargs})


def resolve(ref, **kwargs):
    """解析对象：ref 可为字符串或含 ref/可选 version 的 Mapping；Mapping 版本与显式 version 冲突时报 ValueError。"""
    if isinstance(ref, Mapping):
        if "version" in ref:
            version = ref["version"]
            if version in (None, ""):
                raise ValueError("resolve 的 version 不能为空")
            if "version" in kwargs:
                if kwargs["version"] != version:
                    raise ValueError("resolve 的显式 version 与对象 version 冲突")
            kwargs.setdefault("version", version)
        ref = ref.get("ref")
    return _call("resolve", {"ref": ref, **kwargs})


def publish(path, **kwargs):
    """发布本地产物：path 非空路径（支持 pathlib.Path）；无其他合法参数。"""
    return _call("publish", {"path": os.fsdecode(path), **kwargs})
