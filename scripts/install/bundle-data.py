#!/usr/bin/env python3
"""向随包解释器 site-packages 安装 runtime/data-requirements.txt 的数据依赖。

仅允许随包解释器（sys.prefix 末尾为 runtime/python/interpreter 且上级含 asg.py）。
先安装到临时 --target 目录，再仅移动库与 dist-info（含许可）到 site-packages；
不移动启动器，不生成 .pyc，避免残留构建路径或脚本启动器。
"""

import os
from pathlib import Path
import shutil
import subprocess
import sys
import sysconfig
import tempfile

REQUIREMENTS = Path(__file__).resolve().parents[2] / "runtime" / "data-requirements.txt"
PREFIX_TAIL = ("runtime", "python", "interpreter")
LAUNCHER_DIRS = {"bin", "scripts"}


def _pip_env():
    env = {
        key: value
        for key, value in os.environ.items()
        if not key.upper().startswith("PIP_")
    }
    env["PIP_CONFIG_FILE"] = os.devnull
    env["PIP_DISABLE_PIP_VERSION_CHECK"] = "1"
    env["PIP_NO_INPUT"] = "1"
    env["PYTHONDONTWRITEBYTECODE"] = "1"
    env["PYTHONNOUSERSITE"] = "1"
    return env


def _require_bundled_prefix():
    prefix = Path(sys.prefix).resolve()
    tail = tuple(part.casefold() for part in prefix.parts[-3:])
    if tail != PREFIX_TAIL:
        raise SystemExit(
            f"仅允许随包解释器（.../runtime/python/interpreter）：{prefix}"
        )
    if not (prefix.parent / "asg.py").is_file():
        raise SystemExit(f"随包解释器缺少 runtime/python/asg.py：{prefix}")
    return prefix


def _install(target):
    command = [
        sys.executable,
        "-I",
        "-B",
        "-m",
        "pip",
        "install",
        "--disable-pip-version-check",
        "--no-input",
        "--no-cache-dir",
        "--no-compile",
        "--only-binary=:all:",
        "--require-hashes",
        "--no-warn-script-location",
        "--target",
        str(target),
        "-r",
        str(REQUIREMENTS),
    ]
    result = subprocess.run(
        command,
        env=_pip_env(),
        stdin=subprocess.DEVNULL,
        check=False,
    )
    if result.returncode != 0:
        raise SystemExit(f"数据依赖安装失败（pip 退出码 {result.returncode}）")


def _move_libraries(target, site_packages):
    site_packages.mkdir(parents=True, exist_ok=True)
    for entry in sorted(target.iterdir(), key=lambda item: item.name):
        if entry.name.casefold() in LAUNCHER_DIRS:
            continue
        destination = site_packages / entry.name
        if destination.exists():
            raise SystemExit(f"site-packages 已存在目标，拒绝覆盖：{destination}")
        shutil.move(str(entry), str(destination))


def main():
    if len(sys.argv) != 1:
        raise SystemExit("用法: python -I -B scripts/install/bundle-data.py")
    prefix = _require_bundled_prefix()
    site_packages = Path(sysconfig.get_path("platlib")).resolve()
    if not site_packages.is_relative_to(prefix):
        raise SystemExit(f"site-packages 不在随包解释器内：{site_packages}")
    with tempfile.TemporaryDirectory(prefix="asg-data-") as tmp:
        target = Path(tmp)
        _install(target)
        _move_libraries(target, site_packages)


if __name__ == "__main__":
    main()
