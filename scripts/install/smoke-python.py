#!/usr/bin/env python3
"""生成发行 CI 冒烟测试用的极小离线 wheel。"""

import base64
import hashlib
import sys
import zipfile
from pathlib import Path

DIST = "asg_smoke-1.0.dist-info"
WHEEL_NAME = "asg_smoke-1.0-py3-none-any.whl"


def main() -> None:
    if len(sys.argv) != 2:
        raise SystemExit("usage: python scripts/install/smoke-python.py <wheelhouse>")
    wheelhouse = Path(sys.argv[1])
    wheelhouse.mkdir(parents=True, exist_ok=True)

    files = {
        "asg_smoke.py": b"answer = 42\n",
        f"{DIST}/WHEEL": (
            "Wheel-Version: 1.0\n"
            "Generator: scripts/install/smoke-python.py\n"
            "Root-Is-Purelib: true\n"
            "Tag: py3-none-any\n"
        ).encode(),
        f"{DIST}/METADATA": (
            "Metadata-Version: 2.1\n"
            "Name: asg-smoke\n"
            "Version: 1.0\n"
        ).encode(),
    }

    record = f"{DIST}/RECORD"
    rows = []
    for name, data in files.items():
        digest = base64.urlsafe_b64encode(hashlib.sha256(data).digest()).rstrip(b"=").decode("ascii")
        rows.append(f"{name},sha256={digest},{len(data)}")
    rows.append(f"{record},,")
    files[record] = ("\n".join(rows) + "\n").encode()

    with zipfile.ZipFile(wheelhouse / WHEEL_NAME, "w") as zf:
        for name, data in files.items():
            zf.writestr(name, data)


if __name__ == "__main__":
    main()
