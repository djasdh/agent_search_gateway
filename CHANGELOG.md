# 更新日志

## 0.7.0-rc.3 — 2026-12-26

**第三个候选版。** 现在可以直接用业务问句查找适配器能力。例如，`discover("查找学术论文", repository=True)` 会在已启用的仓库中查找候选，无需事先知道适配器名。

### 能力发现

- MCP `search_capabilities` 和 Python `discover` 的默认模糊检索融合 Fuse.js 与 BM25，中文按相邻双字、英文按词匹配。先对候选排序和去重，再分页；仓库按适配器聚合时也使用完整的排序结果。
- 对象可通过 `objects[].aliases` 声明业务别名，供本地和仓库检索。发现记录可同时返回别名、说明、引用模板和示例。读取对象仍使用原有 `ref`，安装仍使用适配器 ID 或仓库记录。
- 单类别搜索源可通过 `search_engines[].discovery` 补充能力说明与别名。这些字段只用于发现和展示，不改变选源或类别路由。详见[扩展契约](https://github.com/djasdh/agent_search_gateway/blob/v0.7.0-rc.3/docs/extension-v2-contract.md)。

### 升级与配置

- 通过安装脚本指定 `--version 0.7.0-rc.3`。默认使用本地文本检索，无需下载模型；旧版适配器和仓库索引可省略新增字段。
- 如需语义检索，在 `gateway.yaml` 中同时开启 `embedding.enabled` 和 `embedding.discovery`。模糊查询和能力说明会发往配置的向量服务；服务不可用时回退到文本检索。`exact` 和 `regex` 不请求向量服务。可按[本地 CPU 部署指南](https://github.com/djasdh/agent_search_gateway/blob/v0.7.0-rc.3/scripts/local-embedding/README.md)运行独立的 E5 服务。

## 0.7.0-rc.2 — 2026-12-22

**第二个候选版。** 搜索、发现与抓取补齐分页、续读和字段控制，并统一 Python 与 MCP 的参数和结果契约。

### 升级与配置

- 这是预发布版。通过安装脚本显式选择 `--version 0.7.0-rc.2`；默认稳定版通道仍为 `v0.6.2`。
- 以下相对 `0.7.0-rc.1` 的破坏性迁移不保留旧别名：
  - **`search` 参数**：MCP 的 `num_results` 改为 `limit`，`engines`、`categories` 改为非空字符串数组（每项非空且不含逗号）；CLI 选项保留。Python `search` 的 `engines`、`categories` 只接受列表，直接传字符串会拒绝。
  - **分页结果对象**：Python `search` 与 `discover` 返回分页字典（`results`、`page`、`page_size`、`total`、`total_pages`，`search` 另含 `search_id` 等），不再是裸列表；当前页用 `result["results"]`，直接迭代按需逐页读取。`search` 用 `search_id` 加 `page` 读取已保存的后续页（保留 7 天）。
  - **`fetch` 与 `web@`**：MCP 与 Python 的抓取目标参数统一为 `target`，Python 移除 `url` 别名；`web@` 始终直达内置 Web，公开 `source`、`url`、`offset`、`next_offset` 与 `truncated`，支持 `offset`/`max_chars` 续读，拒绝 `source`/`render` 覆盖，且 `data` 不重复携带正文。
  - **`exit_code`**：Python MCP 的 `structuredContent` 将 `exitCode` 改为 `exit_code`，移除旧键；非零退出仍返回 `isError: false`，只有启动失败、超时、取消或传输错误等工具失败才返回 `isError: true`。
  - **`availability`**：适配器安装确认（ACK）的包级 `available` 改名为 `availability`（`full`/`partial`/`none`）；`discover` 每条能力的 `available` 仍为布尔值。
  - **`fields` / `timeout_ms`**：MCP 与 Python `search` 新增可选 `fields`（非空展示字段数组，仅影响最终输出）与 `timeout_ms`（本次搜索总预算）；预算到期返回已完成结果并标记 `partial`/警告，显式翻页仅接受搜索 ID、`page` 与 `fields`。
  - **仓库聚合**：Python `discover(repository=..., group_by="adapter")` 按 `(repository, adapterId)` 聚合适配器并保留全部能力，结果可直接传给 `install`；本地 `discover` 与 MCP 不支持 `group_by`。

### 搜索、发现与抓取

- 搜索分页快照独立存入 `<root>/data/search-results.sqlite`，跨重启保留 7 天；MCP `search` 文本页尾附带搜索 ID 与分页信息，翻页不重新请求上游。Python 搜索候选使用统一公开投影，`fields` 只返回所选公开字段并保留来源、链接与图像元数据。
- 仓库发现支持 `page`/`limit` 分页与懒迭代，并按适配器聚合；发现记录及安装回执的字段与查询契约同步调整。
- 普通 URL 抓取支持 `render`（`auto`/`always`/`never`）与 `offset`/`max_chars` 分段续读，MCP 与 Python 可传搜索结果引用；`clean` 模式优先提取语义正文，结果公开实际来源、URL 与续读位置。
- Python MCP `python` 的 `timeout_ms` 上限调整为 2147483647；输出超限时返回 `truncated`、`total_chars`、`returned_chars` 及各路截断统计。Python 模糊匹配忽略缺失字段并默认匹配 `title`，`parse_text` 扩展日期与数字解析。

## 0.7.0-rc.1 — 2026-12-22

**0.7 系列首个候选版。** 现在可以在同一条 Python 命令里发现、安装并调用适配器。搜索和通用抓取支持跨请求轮询、额度管理及自动换源。

### 升级与配置

- 这是预发布版。通过安装脚本显式选择 `--version 0.7.0-rc.1`；默认稳定版通道仍为 `v0.6.2`。
- 运行时需要内置 `node:sqlite`，推荐 Node.js 22.13+ 的 LTS 版本。安装器会检测实际支持情况。默认在 `<root>/data/source-state.sqlite` 共享调度状态，设置 `source_state.persistent: false` 可改为宿主进程内存。
- 原生商业抓取默认关闭。启用 `fetch.tavily.enabled` 或 `fetch.firecrawl.enabled` 后复用对应搜索源凭据。官方 DeepSeek 接口没有固定免费预算，本地默认上限为 `0`；知乎在未设上限时先查询对应的免费余额。详见[配置指南](https://github.com/djasdh/agent_search_gateway/blob/v0.7.0-rc.1/docs/usage.md)与[厂商计量规则](https://github.com/djasdh/agent_search_gateway/blob/v0.7.0-rc.1/docs/source-quota-providers.md)。

### 搜索与抓取

- **破坏性对齐 MCP `search` 参数**：`num_results` 更名为 `limit`；`engines`、`categories` 改为非空字符串数组（每项非空且不能包含逗号）。不提供旧别名，旧 `num_results` 及字符串形式的 `engines`/`categories` 会被明确拒绝并提示正确写法。内部服务类型、适配器协议、Python `search` 与 `fetch` 不变；CLI 的 `--num-results`/`--engines`/`--categories` 选项保留，向网关发送新格式。
- `search.routing.distribution` 和 `fetch.distribution` 使用同一套规则：`0` 等概率随机，`1` 严格轮询，`2` 按顺序优先用完靠前来源的额度（默认）。搜索保留类别路由、常驻来源、分批并发和结果融合。
- 用 `asg engines status` 查看来源状态与本地预算。`quota.limit`、`period` 和 `retry_interval` 按来源配置。上游明确报告耗尽时，默认等待 24 小时再试；重试不重置本地预算。Tavily 和 Firecrawl 各自按同一密钥共享搜索与抓取预算。
- 普通 URL 优先使用匹配的平台插件；无人接管时依次尝试启用的 Tavily Extract 和 Firecrawl Scrape，失败后由内置 Web 兜底。`fetch(url, source=...)` 支持指定优先来源，`builtin:web` 直达内置抓取。回退成功仅附错误码计数，全部失败才逐项报告。

### 静态适配器仓库 V1

官方仓库为 [asg-adapters](https://github.com/djasdh/asg-adapters)。网关通过独立的 `<root>/repositories.yaml` 管理 GitHub、HTTPS 和本地静态仓库。详见[仓库协议](https://github.com/djasdh/agent_search_gateway/blob/v0.7.0-rc.1/docs/adapter-repository-contract.md)与[运行时契约](https://github.com/djasdh/agent_search_gateway/blob/v0.7.0-rc.1/docs/adapter-runtime-contract.md)。

- 新增 `asg extensions repo list|add <name> <source> [--ref]|remove|enable|disable|update [name]` 管理仓库配置与索引缓存；`asg extensions search --repo <name>` 查询指定仓库能力目录，旧 GitHub `topic:asg-plugin` 搜索保留。
- 新增 `asg extensions install [repo:]adapterId` 精确安装静态仓库适配器，支持同源有效安装离线复用、幂等返回与冲突/完整性错误码；旧 `<owner/repo>[@version]` GitHub Release 安装与 `--backend`/`--no-setup` 保留。
- 安装包包含 `adapter.json`、V2 manifest 和 `index.mjs`；只有声明 `mcp` 服务的包才带私有 `gateway.yaml`。安装时校验包与文件摘要，支持通过主配置 `extensions.<id>.bindings.<source>.transport` 覆盖包内传输。
- Python 支持 `discover(..., repository=True)` 与 `install(target)`。安装成功后当前宿主立即可用，包级 `availability` 分为 `full`、`partial`、`none`，缺失条件由 `missing` 报告；发现记录仍按能力返回布尔值。
- 明确进程模型：HTTP `/mcp` 与 stdio 长期 Node 宿主持有加载状态并在多个 Python 脚本子进程间共享；每次 Python 脚本仍是新子进程，CLI `asg python` 每次新 Node 宿主。已加载版本不热替换，更新/卸载在下一个 Node 宿主进程生效；磁盘 `data/extensions/<id>/` 是共享事实，无全局 IPC、后台同步或隐式升级。
- 目录、配置与文档更新：`repositories.yaml` 与 `gateway.yaml` 一样作为本地实例配置被 `.gitignore` 忽略；README、扩展开发、Python 指南与插件作者 skill 同步补充生产端/网关本地仓库流程、前提与最小脚本。

## 0.6.2 — 2026-12-19

**HTTP `/mcp` 默认提供 `python`。** 升级后直接使用原连接调用 `python`，例如 `{"code":"print(search('量子计算', limit=3))"}`。原有工具全部保留，无需另启 stdio 服务。详见 [Python 接入指南](https://github.com/djasdh/agent_search_gateway/blob/v0.6.2/docs/python.md)。

- HTTP 和 stdio 共用参数及返回契约。HTTP 每次调用使用独立临时目录，可用 `publish()` 保留文件。沿用网关的 Bearer 配置，能调用网关的客户端可在网关机器上以服务用户权限运行脚本和安装依赖。
- 用 `discover(tool="object")` 查看对象类型与范围搜索声明。`search(..., scope=对象)` 只查询所属插件，拒绝不支持的范围、冲突来源或不匹配的版本。`fetch` 可直接接收候选和对象引用，`resolve` 与 `fetch` 均可在 `links` 关系映射中模糊选择。
- V2 对象可通过 `links` 返回带版本的关联引用，集合通过 `data.items` 和 `links.next` / `links.prev` 支持逐页读取。**已有扩展如果使用 `type: "collection"`，需要提供 `data.items` 引用记录数组，空集合传 `[]`；自定义非集合数据请改用独立类型。**
- 适配器可通过 `ctx.mcp.call` 调用 `mcp_sources` 指定的 MCP 实例，接收文本和结构化响应。`adapter_only: true` 允许纯抓取工具免填搜索映射，且不参与全局搜索。详见 [V2 接口契约](https://github.com/djasdh/agent_search_gateway/blob/v0.6.2/docs/extension-v2-contract.md)。
- 模糊搜索保护全角查询语法及协议相对 URL，支持 Unicode 连字符分词。能力别名只参与发现，类别路由使用正式类别名和类别别名。
- Python 模糊匹配可用关系名、`text`、`ref` 查找映射中的原对象；`parse_text` 优先解析 Markdown 中的 JSON 围栏。

## 0.6.1 — 2026-12-19

### 本地 Python 与 Agent 接入

- Linux x64、Linux ARM64、Windows x64 发行包内嵌 CPython 3.12.16，无需安装系统 Python。可用 `asg python -c "print(search('量子计算', limit=3))"`，也可运行脚本文件或从标准输入读取。
- 本地 MCP 客户端以 stdio 启动 `node /安装目录/bin/asg.mjs python --mcp`，仅暴露 `python` 工具。脚本以当前用户权限运行，仅用于可信代码；HTTP MCP 不提供此入口。详见 [Python 接入指南](https://github.com/djasdh/agent_search_gateway/blob/v0.6.1/docs/python.md)。
- 免导入调用 `discover`、`search`、`fetch`、`resolve`、`publish`；可将发现记录传给搜索、将候选直接传给 `resolve`。支持 `fuzzy_search`、`fuzzy_match` 和 `parse_text`，用 `help()` 按需查看参数。
- 预装 Polars、RapidFuzz、XlsxWriter、json-repair、Mistune、python-dateutil、tzdata、Babel。可用 `--with` 或 MCP 的 `packages` 安装额外 wheel，支持离线目录与依赖缓存。

### 搜索与安装

- 搜索可显式启用 `match: "fuzzy"` 容错选源及查询规范化；`variants` 最多提供三个查询变体。变体会实际调用上游，可能产生额外费用。默认仍精确选源。
- 修复 Windows 发行构建的解压路径和输出编码问题；三平台各自构建并在独立环境验证全新安装。

### 服务与升级

- 修复 [#6](https://github.com/djasdh/agent_search_gateway/issues/6)：`asg serve` 的就绪数包含未配置健康检查的服务。可选服务超时后主动停止不再误报崩溃，启动失败只记录一次降级；整栈停止时各服务共享宽限期。
- 修复 [#9](https://github.com/djasdh/agent_search_gateway/issues/9)：自更新和回滚通过当前安装根的 CLI 重启服务，核对运行版本，避免把旧进程的健康响应当成更新成功。
- 多安装根首次升级时，执行更新的仍是旧版脚本。若同机另一个安装根已注册系统服务，可在待更新的安装根执行 `node data/current/scripts/self-update/cli.mjs --no-restart`，再执行 `node bin/asg.mjs restart`，核对该根端口 `/health` 的 `gateway.version`。手动重启不会触发更新器的自动健康检查与回滚。

## 0.6.0 — 2026-12-19

**升级前请迁移 `gateway.yaml` 和第三方扩展。** 本版移除旧配置和隐式回退，建议先备份现有配置，再对照 [0.6.0 配置示例](https://github.com/djasdh/agent_search_gateway/blob/v0.6.0/gateway.yaml.example) 迁移。

### 搜索与能力发现

- 搜索按请求独立调度。限流、额度耗尽和鉴权错误只影响当次请求；核心不再自动保存或召回历史结果。
- `search.sources` 支持多个本地或远程 SearXNG 实例，以及 Streamable HTTP、stdio 上游 MCP 搜索工具。MCP 通过显式字段映射读取 `structuredContent`。各源共用候选校验、去重、融合与重排，支持可选的调用量和费用元数据。
- 新增 MCP 工具 `search_capabilities`。通过 `tool` 筛选搜索或抓取能力，支持 Fuse.js 模糊匹配、精确匹配、限时正则和空查询枚举。例如 `{"tool":"fetch","query":"pdf","match":"exact"}`。发现过程不调用上游。

### 对象、扩展与抓取

- 统一搜索候选和 `插件ID@地址` 对象引用，支持版本与分段。V2 扩展可声明对象读取及按授权使用缓存、分段索引、HTTP、页面抓取、浏览器和文件服务。索引默认关闭。
- 抓取在查缓存前只选一次来源。匹配异常或已接管插件调用失败时明确报错；正常未命中仍走通用抓取。文件元数据写入失败不再返回无效链接。
- 单个坏扩展独立隔离。扩展目录等宿主级加载错误会使 MCP 初始化返回 HTTP 500，修复后可重试；CLI `engines` 和 `categories` 同步报告失败。

### 从 0.5.1 迁移

1. 将顶层 `searxng` 移入 `search.sources.<实例ID>`，补上 `type: searxng`。删除 `search.routing.searxng_role`，改用类别路由配置角色。具名引擎写作 `实例ID:引擎名`。不使用 SearXNG 可省略该实例，网关不再隐式探测本机服务。

   ```yaml
   search:
     sources:
       local:
         type: searxng
         url: http://127.0.0.1:8888
         timeout_ms: 5000
   ```

2. 移除 `search.cache_ttl_ms`、`search.cache_max_entries` 和顶层 `corpus`。有持久化需求的扩展显式申请缓存或索引服务。
3. 扩展使用 `asg-extension.json`、`api_version: 2`。抓取来源以 `id` 标识，能力从字符串数组改为对象数组，例如 `[{"name":"article"}]`。搜索适配器按统一候选协议返回 `ref` 和文本。

详见 [网关协议](https://github.com/djasdh/agent_search_gateway/blob/v0.6.0/docs/gateway-protocol.md) 和 [V2 扩展契约](https://github.com/djasdh/agent_search_gateway/blob/v0.6.0/docs/extension-v2-contract.md)。
