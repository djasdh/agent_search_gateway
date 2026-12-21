# Agent Search Gateway

统一搜索/抓取网关：无状态多源搜索、能力发现与 V2 插件对象服务，CLI 入口为 `asg`。

## 文档

- [网关协议](docs/gateway-protocol.md)
- [扩展接口契约](docs/extension-v2-contract.md)
- [扩展开发](docs/extensions.md)
- [引擎 Provider 注册](docs/engine-provider.md)
- [抓取插件契约](docs/fetch-plugin-contract.md)
- [无状态搜索需求](docs/stateless-search-requirements.md)
- [回归检查](docs/testing.md)
- [Python MCP 与脚本](docs/python.md)
- [适配器仓库协议（草案）](docs/adapter-repository-contract.md)
- [适配器运行时契约（草案）](docs/adapter-runtime-contract.md)

## Agent 接入：直接调用 `python`

连接网关现有的 HTTP MCP 地址（默认 `http://127.0.0.1:3000/mcp`），工具列表中即可看到 `python`。沿用原连接和认证配置，无需再启动 stdio 服务。调用示例：

```json
{"code":"print(search('量子计算', limit=3))"}
```

无需导入网关函数或预先列出来源。已知源可直接传 `engines=[来源ID]`；需要找新来源时用 `discover('论文')`，查参数用 `help(search)`。脚本在网关所在机器上以服务进程的用户权限运行。

- 只需 `python` 一个工具时，stdio 客户端也可启动 `node /安装目录/bin/asg.mjs python --mcp`。两种接入的参数与输出一致。
- `asg python report.py`：发行包已预装 Polars、RapidFuzz 和 XlsxWriter，可离线处理表格、匹配对象和生成 Excel。其他依赖仍可通过 `--with` 指定。
- 发行构建内嵌 CPython 3.12.16，源码开发可通过 `ASG_PYTHON` 指定解释器。详见 [Python MCP 与脚本入口](docs/python.md)。

`asg search 'ＡＩ 数据' --match fuzzy --variants '人工智能数据,AI data'` 可通过运行中的网关查询规范化文本及指定变体。`--match fuzzy` 还支持近似匹配 `--engines` 和 `--categories`；`--variants` 最多指定三个逗号分隔的额外查询。两项均可独立使用。
