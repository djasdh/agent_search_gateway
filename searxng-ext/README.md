# searxng-ext —— 本地 searxng 免费扩展（AGPL-3.0-or-later）

本目录是**我们自建/改造的 searxng 免费引擎**，作为 **AGPL-3.0-or-later** 的独立分发
存在（完整许可文本见本目录 [`LICENSE`](./LICENSE)）。

## 许可边界（重要）

- 这些文件是 **searxng（AGPL-3.0）的衍生作品**，因此**一律 AGPL-3.0-or-later**，
  每个文件顶部带 `SPDX-License-Identifier: AGPL-3.0-or-later`。
- 本仓库（`agent_search_gateway`）的**其余部分为 MIT**（见仓库根 `LICENSE`）。
  **两者不混用**：本目录整体按 AGPL 分发。
- 这些扩展**不作为上游贡献**提交给 searxng（不开 PR、不并入上游树）；
  仅在此按 AGPL 分发，由使用者自行安装进自己的 searxng。
- 引擎代码只从 searxng 的 `searx/engines/` 加载（searxng 无外部引擎目录），
  故需复制/链接进 searxng 源码树才能运行（见下）。

## 内容

```
searx/engines/
  cnki.py        知网学术检索（KNS 站内接口，零凭据；默认绕开代理）
settings.example.yml   手动安装参考配置（免费引擎：cnki / tineye）
settings.template.yml  一键安装器渲染 settings.yml 用的模板
tests/                 cnki 解析器的离线回归测试
```

- 仅包含免费引擎（cnki，以及 searxng 上游自带的 tineye）。
- 不包含商业 API 适配器、商业配额插件或任何商业 API 密钥注入机制。
- 上游自带的 exaapi 引擎会在配置模板与一键安装器生成的配置中显式移除。

## 安装

```bash
# 复制进你的 searxng 源码树（默认 $HOME/Projects/searxng）
./searxng-ext/install.sh /path/to/searxng
```

然后在 searxng 的 `settings.yml` 里按 [`settings.example.yml`](./settings.example.yml)
启用 cnki / tineye，并重启 `searxng.service`。

一键安装器升级时会清理旧版托管的商业扩展文件，同时保留其它用户定制引擎文件。

## 测试

解析器的离线回归测试（不联网，用实测抓取的 HTML 裁剪样本；`searx` 被 stub）：

```bash
python3 -m unittest discover -s searxng-ext/tests
```
