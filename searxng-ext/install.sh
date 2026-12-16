#!/usr/bin/env bash
# 将 searxng-ext 的免费引擎安装到 searxng 源码树。
# 用法: ./install.sh [/path/to/searxng]    (默认 $HOME/Projects/searxng)
#
# 说明: searxng 只从 searx/engines/ 加载引擎，没有外部目录机制，
# 所以必须把文件放进它的源码树。
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SEARXNG_DIR="${1:-$HOME/Projects/searxng}"

if [ ! -d "$SEARXNG_DIR/searx/engines" ]; then
  echo "找不到 $SEARXNG_DIR/searx/engines; 用法: ./install.sh /path/to/searxng" >&2
  exit 1
fi

cp -v "$DIR"/searx/engines/cnki.py "$SEARXNG_DIR/searx/engines/"

echo
echo "完成。下一步:"
echo "  1) 按 settings.example.yml 在你的 settings.yml 里启用免费引擎"
echo "  2) systemctl --user restart searxng.service"
