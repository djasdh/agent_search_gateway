# Third-Party Licenses & Attributions

本项目以 MIT 许可开源（见 LICENSE）。以下列出直接依赖、引用的开源组件及其许可证，以及代码借鉴来源。

## 随包 Python

发行包的 `runtime/python/interpreter/` 使用 [python-build-standalone 20261215](https://github.com/astral-sh/python-build-standalone/releases/tag/20261215) 的 CPython 3.12.16 标准 GIL `install_only_stripped` 二进制，按平台原样解压。CPython 采用 PSF License Version 2 及随附历史许可；上游[构建工程](https://github.com/astral-sh/python-build-standalone/tree/20261215)采用 MPL-2.0。保留归档内的许可文件，附加组件许可见发行包 `runtime/python/python-licenses.rst`（[上游汇编](https://github.com/astral-sh/python-build-standalone/blob/20261215/python-licenses.rst)，各平台实际组件有所区别）。归档同时包含 [pip](https://github.com/pypa/pip) 26.3.1，采用 MIT 许可证；pip 自身及其随附 vendored 组件的许可文件保留在归档的 `pip-26.3.1.dist-info/licenses/` 中。Linux 版本动态链接系统 glibc（LGPL）等系统库；Windows 版本含 Microsoft Visual C++ 运行库，适用微软的再分发条款。

发行构建还在解释器中安装以下 wheel，版本及 SHA-256 见 `runtime/data-requirements.txt`，各组件许可随 `site-packages` 保留：

| 包 | 许可证 | 用途 |
|---|---|---|
| [Polars 及其运行库](https://github.com/pola-rs/polars) | MIT | 表格计算、分组、文件读写 |
| [RapidFuzz](https://github.com/rapidfuzz/RapidFuzz) | MIT | 本地字符串与对象近似匹配 |
| [XlsxWriter](https://github.com/jmcnamara/XlsxWriter) | BSD-2-Clause | Excel 工作簿输出 |
| [json-repair](https://github.com/mangiucugna/json_repair) | MIT | 宽松 JSON 解析 |
| [Mistune](https://mistune.lepture.com/) | BSD-3-Clause | Markdown 围栏与表格解析 |
| [python-dateutil](https://dateutil.readthedocs.io/) | BSD-3-Clause，随附 Apache-2.0 声明 | 日期解析 |
| [tzdata](https://pypi.org/project/tzdata/) | Apache-2.0 | 时区数据 |
| [Babel](https://babel.pocoo.org/) | BSD-3-Clause，区域数据另见 `babel/locale-data/LICENSE.unicode` | 数字解析 |

## npm 运行时依赖

| 包 | 版本 | 许可证 | 用途 |
|---|---|---|---|
| @modelcontextprotocol/sdk | 1.x | MIT | MCP server 框架 |
| [fuse.js](https://github.com/krisk/Fuse) | 7.5.0 | Apache-2.0 | 搜索与抓取能力的本地模糊匹配 |
| playwright | 1.x | Apache-2.0 | 浏览器自动化（fetch 路由③ + browser_* 工具） |
| [sqlite-vec](https://github.com/asg017/sqlite-vec) | 0.1.x | MIT 或 Apache-2.0 | 插件分段索引的 SQLite 向量扩展及平台二进制，按需加载 |
| turndown | 7.x | MIT | HTML → Markdown 转换 |
| @mixmark-io/domino | 2.x | BSD-2-Clause | Node DOM 解析（turndown 用） |
| yaml | 2.x | ISC | gateway.yaml 解析 |
| zod | 4.x | MIT | 配置/工具 schema 校验 |
| unpdf | 1.x | MIT | PDF 正文抽取（fetch 路由 `application/pdf`） |

## npm 开发依赖（测试工具链，不进生产、不分发）

| 包 | 许可证 | 说明 |
|---|---|---|
| vitest / vite / typescript / tsx | MIT / Apache-2.0 等 | 测试与构建 |
| fast-check | MIT | 可重放的网络故障、候选交付与有状态模型测试 |
| oxlint | MIT | JavaScript / TypeScript 函数圈复杂度检查 |
| lightningcss（vitest→vite 传递） | MPL-2.0 | **弱 copyleft（文件级）**。仅测试时使用，未修改其文件，不分发 |

> MPL-2.0 说明：仅当你修改 lightningcss 自身源码文件时才受其约束。本仓库仅作为测试工具链传递依赖使用，未修改，无传染影响。

## 引用的外部服务（独立进程，通过 HTTP API 交互，不并入本仓库代码）

| 服务 | 许可证 | 用途 |
|---|---|---|
| [searxng](https://github.com/searxng/searxng) | AGPL-3.0 | 元搜索后端。以独立进程运行，本仓库通过 `/search?format=json` 调用，不包含/修改其源码 |
| [FlareSolverr](https://github.com/FlareSolverr/FlareSolverr) | MIT | Cloudflare 挑战求解。独立进程，通过 `/v1` 调用 |

> AGPL-3.0 说明：AGPL 约束的是"基于其源码的修改/衍生作品"。searxng 以独立服务运行、通过 HTTP API 交互（类似调用数据库/外部搜索 API），不构成衍生作品。本仓库未修改其源码。

## 可选组件（独立进程/脚本，非 MIT 核心）

| 组件 | 许可证 | 说明 |
|---|---|---|
| [bilibili-api-python](https://pypi.org/project/bilibili-api-python/) | GPL-3.0-or-later | B 站 http 后端的运行时依赖。后端服务已拆到独立仓库 [djasdh/bilibili-article-server](https://github.com/djasdh/bilibili-article-server)（GPL-3.0-or-later），**不随本仓库分发**；由 Bilibili 扩展的 setup 从其 GitHub Release 拉取并独立运行，网关核心（src/）不导入它，仅通过 HTTP 调用 |
| [OpenCLI](https://github.com/jackwener/opencli) | Apache-2.0 | 微博取件的 CLI 后端。网关核心通过 `execFile` 调用，不修改 npm 包；0.4.1 起不再分发或安装其 post adapter override |
| [searxng-ext](./searxng-ext/) | AGPL-3.0-or-later | 本仓库自研的 searxng 免费扩展引擎（cnki，知网学术检索）。以独立文件挂载或复制到 searxng；完整包会随附源码与 `LICENSE` |

## 引用的数据与代码借鉴

| 来源 | 许可证 | 说明 |
|---|---|---|
| [StevenBlack/hosts](https://github.com/StevenBlack/hosts) | MIT | 广告过滤域名列表。数据文件 `data/adblock/hosts` 由 `scripts/update-adlist.sh` 拉取，或网关启动时自动拉取（若缺失/过期） |
| [ihor-sokoliuk/mcp-searxng](https://github.com/ihor-sokoliuk/mcp-searxng) | MIT | 借鉴其 `search.ts` 的 searxng 结果清洗思路（归一化/切片）。实现为独立代码，函数命名与结构均不同 |
| [microsoft/playwright-mcp](https://github.com/microsoft/playwright-mcp) | Apache-2.0 | 参考其"无障碍树快照"交互模式设计 browser_* 工具 |

## 本仓库自研代码

`src/` 下所有 TypeScript 代码为原创（借鉴思路的独立实现，无直接拷贝）。未引入任何 copyleft 组件到生产代码。

---

*更新日期：2026-12-19。如有引用变动请更新此文件。*
