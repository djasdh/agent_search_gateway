# Agent Search Gateway

统一搜索/抓取网关：多源搜索与逐源配额/分发管理、能力发现与 V2 插件对象服务，CLI 入口为 `asg`。

## 文档

- [使用指南：源状态、配额、分发与原生抓取](docs/usage.md)
- [来源额度策略与厂商计量依据](docs/source-quota-providers.md)
- [网关协议](docs/gateway-protocol.md)
- [扩展接口契约](docs/extension-v2-contract.md)
- [扩展开发](docs/extensions.md)
- [引擎 Provider 注册](docs/engine-provider.md)
- [抓取插件契约](docs/fetch-plugin-contract.md)
- [回归检查](docs/testing.md)
- [Python MCP 与脚本](docs/python.md)
- [适配器仓库协议](docs/adapter-repository-contract.md)
- [适配器运行时契约](docs/adapter-runtime-contract.md)
- 历史文档：[无状态搜索需求](docs/stateless-search-requirements.md)（已被[使用指南](docs/usage.md)替代）

## 扩展与适配器仓库

ASG 负责发现、加载和调用插件。插件用 Extension V2 的 `provides` / `objects` 声明对外能力，用 `services` 声明自己需要的宿主服务。比如同一个 `fetch(url)`，可以由插件调用抓取 MCP、HTTP 接口或本机 CLI 来实现。官方 `asg-adapters` 工厂目前只生成 MCP 适配器，第三方仓库可发布其他实现。

普通 URL 优先匹配平台插件，也可用 `fetch(target, source=抓取发现记录或来源ID)` 指定优先实现；插件接管后失败只在其他匹配插件间回退。没有插件接管时，网关依次尝试启用的原生商业抓取源 `native:tavily` / `native:firecrawl`，最后由内置 Web 兜底；显式指定原生源优先，`web@`、显式 `builtin:web` 与 `ctx.fetch.page` 直达内置 Web。回退成功只返回正文和 `errorCounts`，全部失败才逐项报告，所有尝试共用取消与 `fetch.timeout_ms` 总预算。详见[选源与回退](docs/fetch-plugin-contract.md#普通-url-的选源与回退)与[使用指南](docs/usage.md)。

扩展可从静态适配器仓库安装。仓库列表在独立的 `<root>/repositories.yaml`，不写入 `gateway.yaml`；`official` 默认指向 `github:djasdh/asg-adapters` 的 `main`。生产端 `asg-adapters` 或网关项目发布到 GitHub 之前，可先用本地仓库验证：

```sh
asg --root /path/to/asg-root extensions repo add local /path/to/asg-adapters
asg --root /path/to/asg-root extensions search --repo local "天气"
asg --root /path/to/asg-root extensions install local:open-meteo-cmer81
```

`extensions repo list/add/remove/enable/disable/update` 管理仓库配置与索引缓存；`extensions install [repo:]adapterId` 精确安装并支持同源有效安装的离线复用（旧 GitHub Release 安装和 `extensions search` 保留，`extensions search --repo <name>` 查询仓库索引）。仅声明 `mcp` 服务的包随附私有 `gateway.yaml` 定义包内 MCP 来源，可在主配置用 `extensions.<id>.bindings.<source>.transport` 完整替换传输；覆盖只在当前 Node 宿主装配进程内合成，不写回磁盘、不隐式同步，也不热替换已加载版本。详见 [扩展开发与适配器仓库](docs/extensions.md)。

## Agent 接入：直接调用 `python`

连接网关现有的 HTTP MCP 地址（默认 `http://127.0.0.1:3000/mcp`），工具列表中即可看到 `python`。沿用原连接和认证配置，无需再启动 stdio 服务。调用示例：

```json
{"code":"print(search('量子计算', limit=3))"}
```

无需导入网关函数或预先列出来源。已知源可直接传 `engines=[来源ID]`；需要找新来源时用 `discover('论文')`，查参数用 `help(search)`。脚本在网关所在机器上以服务进程的用户权限运行。

- 适配器仓库使用 `discover(repository=...)` 发现、`install(target)` 安装并立即在当前 Node 宿主加载；不新增平台专用函数，业务由 agent 组合 `discover`、`install`、`search`、`fetch`、`resolve`、`publish`。HTTP `/mcp` 与 stdio 宿主持有已加载状态并在多个 Python 脚本间共享，每个脚本仍是新 Python 进程；已加载版本的更新/卸载在下一个 Node 宿主进程生效，不热替换或隐式同步。详见 [Python MCP 与脚本](docs/python.md)。
- 只需 `python` 一个工具时，stdio 客户端也可启动 `node /安装目录/bin/asg.mjs python --mcp`。两种接入的参数与输出一致。
- `asg python report.py`：发行包已预装 Polars、RapidFuzz 和 XlsxWriter，可离线处理表格、匹配对象和生成 Excel。其他依赖仍可通过 `--with` 指定。
- 发行构建内嵌 CPython 3.12.16，源码开发可通过 `ASG_PYTHON` 指定解释器。详见 [Python MCP 与脚本入口](docs/python.md)。

`asg search 'ＡＩ 数据' --match fuzzy --variants '人工智能数据,AI data'` 可通过运行中的网关查询规范化文本及指定变体。`--match fuzzy` 还支持近似匹配 `--engines` 和 `--categories`；`--variants` 最多指定三个逗号分隔的额外查询。两项均可独立使用。

网关按显式配置管理逐源额度、临时耗尽/限流等待与轮换游标（默认持久化于 `<root>/data/source-state.sqlite`，可切换为宿主内存），并支持 `search.routing.distribution` / `fetch.distribution` 分发模式。Agent 无需配置这些能力，也没有新增工具参数；配置、默认额度依据与抓取优先级见[使用指南](docs/usage.md)与[来源额度策略](docs/source-quota-providers.md)。
