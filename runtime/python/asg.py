"""Agent Search Gateway 的 Python 原子函数。

一次调用对应一次同步桥接，参数与返回值使用 JSON 原生类型；
普通失败抛出 RuntimeError，带稳定错误码时抛出其子类 AsgError（可用 .code 读取）。
"""

import os
from _asg_bootstrap import AsgError, call as _call

__all__ = ["discover", "search", "fetch", "resolve", "publish"]


def discover(query="", **kwargs):
    """发现能力：query 字符串（可选，最多 256 字符）；kwargs 可含 tool（search/fetch）、match（regex/exact/fuzzy）、limit（1-50）。"""
    return _call("discover", {"query": query, **kwargs})


def search(query, **kwargs):
    """搜索：query 非空字符串；kwargs 可含 engines、categories（非空字符串数组，项不含逗号）、limit（正整数）。"""
    return _call("search", {"query": query, **kwargs})


def fetch(url, **kwargs):
    """抓取：url 非空字符串；无其他合法参数。"""
    return _call("fetch", {"url": url, **kwargs})


def resolve(ref, **kwargs):
    """解析对象：ref 非空字符串；kwargs 仅可含 version（非空字符串）。"""
    return _call("resolve", {"ref": ref, **kwargs})


def publish(path, **kwargs):
    """发布本地产物：path 非空路径（支持 pathlib.Path）；无其他合法参数。"""
    return _call("publish", {"path": os.fsdecode(path), **kwargs})
