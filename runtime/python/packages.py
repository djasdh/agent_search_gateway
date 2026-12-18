"""为 --with 依赖准备本地隔离安装目录（原子发布、可复用缓存）。"""

import hashlib
import json
import os
import platform
import re
import shutil
import subprocess
import sys
import tempfile
import zipfile
from email.parser import Parser

PIP_TIMEOUT = 30
_NAME_RE = re.compile(r"^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$")
_VERSION_RE = re.compile(r"^[A-Za-z0-9](?:[A-Za-z0-9._+!-]*[A-Za-z0-9])?$")
_DIRECT_REF_RE = re.compile(r"^\s*[A-Za-z0-9][A-Za-z0-9._-]*(?:\[[^\]]*\])?\s*@\s*\S+")
_PIP_RUNNER = """import os, runpy, sys
if os.environ.pop("ASG_PIP_OFFLINE", "") == "1":
    _blocked = {
        "socket.__new__", "socket.bind", "socket.connect", "socket.sendto", "socket.sendmsg",
        "socket.getaddrinfo", "socket.gethostbyname", "socket.gethostbyaddr",
        "socket.getnameinfo", "socket.getservbyname", "socket.getservbyport", "urllib.Request",
    }
    def _audit(event, args):
        if event in _blocked:
            raise RuntimeError("离线安装禁止网络访问: " + event)
    sys.addaudithook(_audit)
sys.argv = sys.argv[1:]
runpy.run_module("pip", run_name="__main__", alter_sys=True)
"""


def _normalize_name(name):
    return re.sub(r"[-_.]+", "-", name).lower()


def _parse_requirement(raw):
    if not isinstance(raw, str):
        raise ValueError("依赖项必须是字符串")
    if raw.count("==") == 1:
        name, version = raw.split("==", 1)
        if not _NAME_RE.fullmatch(name) or not _VERSION_RE.fullmatch(version):
            raise ValueError(f"非法依赖项：{raw!r}")
        norm = _normalize_name(name)
        version = version.lower()
        return norm, f"{norm}=={version}", version
    if "==" in raw or not _NAME_RE.fullmatch(raw):
        raise ValueError(f"非法依赖项：{raw!r}")
    norm = _normalize_name(raw)
    return norm, norm, None


def _normalize_requirements(requirements):
    if not isinstance(requirements, (list, tuple)):
        raise ValueError("依赖项必须是字符串列表")
    if not requirements:
        raise ValueError("至少需要一个依赖项")
    chosen = {}
    for raw in requirements:
        name, spec, version = _parse_requirement(raw)
        if name in chosen and chosen[name][0] != version:
            raise ValueError(f"同一依赖存在互斥版本：{name}")
        chosen.setdefault(name, (version, spec))
    return sorted(spec for _, spec in chosen.values())


def _resolve_wheelhouse(wheelhouse):
    candidate = wheelhouse if wheelhouse else os.environ.get("ASG_PYTHON_WHEELHOUSE")
    if not candidate:
        return None, "pypi"
    if not isinstance(candidate, str) or not os.path.isabs(candidate) or not os.path.isdir(candidate):
        raise ValueError(f"wheelhouse 必须是绝对本地目录：{candidate!r}")
    local = os.path.realpath(candidate)
    return local, "wheelhouse:" + local


def _wheel_has_direct_ref(path):
    with zipfile.ZipFile(path) as archive:
        names = [name for name in archive.namelist() if name.endswith(".dist-info/METADATA")]
        for name in names:
            metadata = Parser().parsestr(archive.read(name).decode("utf-8", "replace"))
            for value in metadata.get_all("Requires-Dist") or []:
                if _DIRECT_REF_RE.match(value):
                    return True
    return False


def _safe_wheel_entry(entry):
    return (
        entry.name.lower().endswith(".whl")
        and not entry.is_symlink()
        and entry.is_file(follow_symlinks=False)
    )


def _offline_wheels(wheelhouse):
    wheels = []
    with os.scandir(wheelhouse) as entries:
        for entry in entries:
            if _safe_wheel_entry(entry) and not _wheel_has_direct_ref(entry.path):
                wheels.append(entry.path)
    return sorted(wheels)


def _platform_key():
    plat = f"{sys.platform}|{platform.system()}|{platform.machine()}"
    abi = (
        f"{sys.implementation.name}|{sys.version_info[0]}.{sys.version_info[1]}"
        f"|{getattr(sys, 'abiflags', '')}|{getattr(sys.implementation, 'cache_tag', '')}"
    )
    return plat, abi


def _cache_dir(root, specs, source_label):
    plat, abi = _platform_key()
    payload = {
        "platform": plat,
        "abi": abi,
        "source": source_label,
        "requirements": specs,
    }
    raw = json.dumps(payload, ensure_ascii=True, sort_keys=True, separators=(",", ":"))
    digest = hashlib.sha256(raw.encode("utf-8")).hexdigest()
    base = os.path.abspath(os.path.join(os.fspath(root), "data", "python"))
    return os.path.join(base, digest)


def _pip_env():
    env = {k: v for k, v in os.environ.items() if not k.upper().startswith("PIP_")}
    env.pop("ASG_PIP_OFFLINE", None)
    env["PIP_CONFIG_FILE"] = os.devnull
    env["PIP_DISABLE_PIP_VERSION_CHECK"] = "1"
    env["PIP_NO_INPUT"] = "1"
    env["PYTHONNOUSERSITE"] = "1"
    return env


def _install(specs, target, offline_dir):
    cmd = [
        sys.executable,
        "-I",
        "-c",
        _PIP_RUNNER,
        "pip",
        "install",
        "--target",
        target,
        "--only-binary=:all:",
        "--isolated",
        "--disable-pip-version-check",
        "--no-input",
        "--no-cache-dir",
    ]
    env = _pip_env()
    if offline_dir is not None:
        env["ASG_PIP_OFFLINE"] = "1"
        cmd.append("--no-index")
        for wheel in _offline_wheels(offline_dir):
            cmd.extend(["--find-links", wheel])
    cmd.extend(specs)
    try:
        result = subprocess.run(
            cmd,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            env=env,
            shell=False,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=PIP_TIMEOUT,
            check=False,
        )
    except subprocess.TimeoutExpired:
        raise RuntimeError(f"pip 安装超时（{PIP_TIMEOUT} 秒）") from None
    if result.returncode != 0:
        detail = (result.stdout or "").strip()[-2000:]
        raise RuntimeError(f"pip 安装失败（退出码 {result.returncode}）：{detail}")


def _publish(temp_dir, cache_dir):
    try:
        os.rename(temp_dir, cache_dir)
        return True
    except OSError:
        if os.path.isdir(cache_dir):
            return False
        raise


def prepare_packages(requirements: list[str], root: str, wheelhouse: str | None) -> str:
    """校验并安装依赖到带缓存的绝对目录，失败不缓存。"""
    specs = _normalize_requirements(requirements)
    offline_dir, source_label = _resolve_wheelhouse(wheelhouse)
    cache_dir = _cache_dir(root, specs, source_label)
    if os.path.isdir(cache_dir):
        return cache_dir
    base = os.path.dirname(cache_dir)
    os.makedirs(base, exist_ok=True)
    temp_dir = tempfile.mkdtemp(prefix=".tmp-", dir=base)
    published = False
    try:
        _install(specs, temp_dir, offline_dir)
        published = _publish(temp_dir, cache_dir)
    finally:
        if not published and os.path.exists(temp_dir):
            shutil.rmtree(temp_dir, ignore_errors=True)
    return cache_dir
