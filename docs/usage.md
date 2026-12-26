# 使用指南：源状态、配额、分发与原生抓取

本文是网关运行行为的简明操作入口。配置只写在 `<root>/gateway.yaml` 与 `secrets.yaml`（模板见仓库根目录的 `gateway.yaml.example`、`secrets.yaml.example`）；Agent 照常调用现有 `search` / `fetch` / `python` 工具即可，**不需要配置配额、分发或原生抓取，也没有为此新增 MCP/Python 工具或参数**。

协议、插件契约与历史文档的入口见 [README](../README.md)。厂商默认额度的官方依据集中记录在 [来源额度策略与厂商计量依据](source-quota-providers.md)。

## 运行环境

需要提供内置 `node:sqlite`（`DatabaseSync`）的 Node.js：官方 Node.js 22.13+（23.x 需 23.4+）或更新且未禁用 SQLite 的构建，无需 `--experimental-sqlite`。`source_state.persistent: false` 的内存模式同样依赖该内置模块；安装脚本会探测可用运行时，缺失时自动下载受支持的官方 LTS。

## 1. 源运行状态

`gateway.yaml`：

```yaml
source_state:
  persistent: true   # 默认 true；false 使用宿主内存
```

- `persistent: true`（默认）：逐源额度用量、轮换游标及明确耗尽/限流等待状态保存在 `<root>/data/source-state.sqlite`，通过 SQLite 短事务跨进程共享。
- `persistent: false`：仅保存在当前 Node 宿主内存中，不跨进程、也不跨重启；HTTP `/mcp` 与 `asg python --mcp` 这类长期宿主内的多个请求共享该内存状态，新进程互不可见。
- 来源状态只用于选源与配额控制。搜索分页独立存储，不参与新搜索的召回或排序。

### 搜索翻页

首次调用 `search` 传 `{"query":"Python asyncio","limit":5}`；`engines`、`categories` 为非空字符串数组（每项非空且不含逗号），例如 `{"query":"Python asyncio","limit":5,"engines":["web"],"categories":["general"]}`。旧参数 `num_results` 与字符串形式的 `engines`/`categories` 会被拒绝并提示正确写法。MCP `search` 仍返回 Markdown 文本，页尾给出搜索 ID、当前页/总页数、总条数、每页条数与 7 天有效期。翻页时只传 `query`（替换为返回的搜索 ID）和 `page`（可另传 `fields` 限定展示字段），例如 `{"query":"上次返回的搜索 ID","page":2}`。CLI 对应 `asg search <搜索ID> --page 2`。

页码从 1 开始，可跳页或重读，页宽按首次搜索实际生效的数量固定。传 `page` 只读同一批已排序结果，不请求上游、不推进轮换。省略 `page` 始终发起新搜索，即使 `query` 是一个搜索 ID。同时传其他搜索参数（显式翻页仅可额外携带 `fields`）、ID 不存在或过期、页码越界时返回错误。

结果保存在 `<root>/data/search-results.sqlite`，自搜索起保留 7 天，翻页不续期。同一安装根的 MCP 和 Python 可共用搜索 ID，重启后仍能读取。Python 中 `for row in search("关键词", limit=5): print(row["ref"])` 按需遍历所有页；只取当前页用 `result["results"]`，详见 [Python 使用说明](python.md)。

### 搜索时间预算

MCP `search` 与 Python `search` 支持可选正整数 `timeout_ms`（上限 2147483647）：本次搜索的总时间预算（毫秒），默认使用网关配置。超时后返回已完成的结果。未传入时沿用 `search.request_timeout_ms`；该参数只约束本次搜索，不改变 Python 脚本自身执行期限。

预算到期时保留已完成来源的结果：MCP 文本保留预算耗尽与未完成源提示，Python 分页元数据带 `"partial": true`（完整结果与正常空命中为 `false`；按搜索 ID 读取保存的后续页沿用同一标记，与首次入库结果一致）。没有任何可用结果且预算耗尽时返回 `SEARCH_TIMEOUT`；各源在预算内正常返回空命中不视为超时。显式 `page` 翻页只接受 `query`（搜索 ID）与 `page`（可另带 `fields`），传入 `timeout_ms` 会被拒绝。详见 [Python 使用说明](python.md)。

### 按字段展示

MCP `search` 与 Python `search` 都支持可选的 `fields` 参数（非空数组），只影响最终展示，不会发送给搜索来源或上游，也不改变排序、去重或已保存的分页快照。可选字段：

`ref`、`title`、`url`、`text`、`sources`、`engines`、`score`、`published_at`、`range`、`version`、`key`、`image_url`、`thumbnail_url`、`resolution`、`image_format`、`image_source`。

MCP 示例：首次搜索 `{"query":"Python asyncio","fields":["ref","title","url"]}`，翻页可同时指定 `{"query":"<搜索 ID>","page":2,"fields":["ref","title"]}`。未传 `fields` 时保持默认 Markdown；指定后成功页只展示所选候选字段，并保留分页信息与必要警告，不输出未选择的字段；失败仍返回原错误。非法 `fields`（空数组、未知字段或非数组）会被参数校验拒绝。Python 返回当前页候选对象，`fields` 限制每行返回的公开字段，详见 [Python 使用说明](python.md)。

查看来源状态：

```sh
asg --root <root> engines status
```

该命令只读展示受预算管理的搜索源与原生抓取源（不包含内置 Web）的启用与可用状态、已用量/上限、单位、周期、恢复时间及配额来源（`quota_source`: `default`/`override`），不探测上游，也不输出密钥或账户哈希。

`--json` 输出为单个 result：`command` 为 `"engines.status"`，`data` 包含 `persistent`、`shared`、`scope`（`"installation"` 或 `"process"`）与 `sources`。每行字段包括 `side`、`id`、`enabled`、`available`、`used`、`limit`、`unit`、`period`、`reset_at`、`quota_source`，按状态可能带 `retry_at` 与 `reason`，没有单独的行级 `override` 字段。`persistent: true` 时 `shared: true`、`scope: "installation"`（跨进程共享状态库）；`persistent: false` 时 `shared: false`、`scope: "process"`，仅反映当前 CLI 进程内存状态，不包含其他宿主用量。

## 2. 逐源配额

搜索源与原生商业抓取源均可选配置。可用位置：

- `search.sources.<key>.quota`：SearXNG、普通 MCP（`adapter_only` 绑定来源不接受）。
- `search.<vendor>.quota`：原生商业搜索源 `exa` / `tavily` / `firecrawl` / `zhihu` / `deepseek`。
- `search.reverse_image.tracemoe_quota`、`search.reverse_image.saucenao.quota`、`search.reverse_image.baidu.quota`：反向图搜附加源。
- `extensions.<engineId>.quota`：第三方搜索扩展（按完整 engineId，如 `gateway.search:example`）。
- `fetch.tavily.quota` / `fetch.firecrawl.quota`：原生商业抓取源。

```yaml
search:
  sources:
    searxng:
      type: searxng
      url: http://127.0.0.1:8888
      quota:
        limit: 100          # -1 不限；0 禁用；正整数为周期上限
        period: daily       # daily | monthly | once
        retry_interval: 3600 # 正整数秒，省略默认 86400
  tavily:
    enabled: true
    quota:
      limit: 1000
      period: monthly

fetch:
  tavily:
    enabled: true
    quota:
      limit: 1000
      period: monthly
```

字段语义：

| 字段 | 取值 | 说明 |
| --- | --- | --- |
| `quota.limit` | `-1` / `0` / 正整数 | `-1` 明确不限；`0` 禁用（不发起出站）；正整数为当前周期可用上限。 |
| `quota.period` | `daily` / `monthly` / `once` | `daily`、`monthly` 按 UTC 自然日/自然月重置；`once` 永不自动重置。省略字段沿用来源默认值。 |
| `quota.retry_interval` | 正整数秒 | 上游明确报告额度耗尽后的默认重试等待，省略为 86400 秒。 |

运行语义：

- **本地预算范围**：本地预算只覆盖 ASG 观测到的调用（预扣与上游用量/错误反馈），**不是厂商实际账单**；厂商账单、实际余额与套餐限制以官方平台为准。同厂商不同 API Key 分别计算本地预算；同一 API Key 的搜索与抓取共享预算，ASG 之外的其他客户端或工具使用同一密钥产生的用量不纳入；持久化开启时同一安装根下的 ASG 进程共享本地状态。
- **本地预算重置与耗尽等待分开**：本地周期额度用尽后到下一个周期起点恢复（`once` 不自动恢复）；上游明确报告额度耗尽时，从报告时刻起等待 `retry_interval`（或上游明确给出的 `retryAfter`）后再尝试。周期重置不会清除尚未到期的耗尽等待，等待到期也不会重置本周期已用额度。
- 上游限流 `rate_limited` 只有在给出明确有限等待时间时才临时跳过；普通 429/402/消息关键词不会被推断为额度耗尽。网关不做健康评分或永久封禁；其他失败只影响本次请求。
- **共享预算**：`tavily`、`firecrawl` 的搜索与原生抓取复用同一厂商账户（按 `secrets.search.<vendor>.api_key` 识别）和预算；知乎站内与全网共享同一 `search.zhihu.quota` 配置与同一密钥账户。`limit` / `period` 可只在一侧配置并共享，或两侧一致；两侧冲突会在加载配置时拒绝。`retry_interval` 不跨侧继承，可各自配置。
- `adapter_only` 的 MCP 绑定来源不接受 `quota`；原生商业搜索源使用 `search.<vendor>.quota`，第三方搜索扩展使用 `extensions.<engineId>.quota`。
- **Builtin Web**：内置 Web 不参与逐源配额/额度账本，也不出现在 `engines status` 列表中；`builtin:web`、`web@` 与 `ctx.fetch.page` 只作为内置抓取路径或兜底。
- **特殊默认**：
  - 官方 DeepSeek API（生效的 `base_url` 主机为 `api.deepseek.com`）未提供固定免费额度，未显式配置 `quota.limit` 时默认 `limit: 0`，需启用该源、配置密钥并显式配置正整数或 `-1`（明确不限）才发起调用；自建或代理 `base_url` 默认 `-1` 不限。Harness 模式仍有模型 token 成本，不由本地 requests 配额计量。
  - 知乎未显式配置 `quota.limit` 时（即使配置了 `period` 或 `retry_interval`），每次业务搜索前先调用官方免费 `GET /api/v1/quota?APIIDs=zhihu_search` 或 `global_search` 检查对应 `RemainingQuota`，未确认免费余额（含 `0`、查询失败或结构异常）不发送业务请求；显式 `quota.limit` 对站内与全网两边共享并跳过该查询。
- **默认额度**：其余商业来源按官方可核验事实给出默认额度和单次预扣；未知来源/自建 SearXNG/MCP 未配置时不设本地次数上限（`-1`）、`period: daily`，不臆造额度。完整列表、官网链接与单次预扣口径见 [来源额度策略与厂商计量依据](source-quota-providers.md)。Agent 不需要知道或配置这些默认值。

## 3. 分发模式

```yaml
search:
  routing:
    distribution: 2   # 默认
fetch:
  distribution: 2     # 默认
```

`search.routing.distribution` 与 `fetch.distribution` 接受同一组数字：

| 值 | 模式 | 行为 |
| --- | --- | --- |
| `0` | 随机 | 每次在候选源间等概率随机排序（采用无偏洗牌，不重复）。 |
| `1` | 严格轮询 | 按持久化游标依次轮换；不同选择范围分别维护游标，跨请求、跨进程共享。 |
| `2` | 顺序打满（默认） | 按固定顺序优先使用靠前且可用的源，不使用轮换游标；搜索跨请求持续使用首个来源，直到其额度用尽或暂不可用再轮到下一个；抓取同样跨请求优先使用靠前来源，单次请求内失败/暂不可用时沿链路继续后续源直到成功或进入 Web 兜底。 |

- 搜索仍沿用现有 `resident` / `rotating` / `fallback` 角色与 `fanout` 分批逻辑；某批清洗后有贡献即停止后续轮换批次，不因未填满结果数继续查询其他源。`distribution` 只作用于自动分配的 `rotating` 组：优先级确定后过滤暂不可用源，按模式推进分配，再按原 `fanout` 宽度重新分批；显式选择保持原顺序与范围，常驻与兜底语义不变。
- 抓取侧 `fetch.distribution` 只控制未匹配平台插件时通用商业抓取源的尝试顺序/分配；平台插件匹配优先及插件接管后的旧规则不受影响（见下节）。**内置通用 Web 抓取不参与 `fetch.distribution` 排序与额度状态。**

## 4. 原生商业抓取

网关内置两个直连官方的原生抓取源：`native:tavily` 与 `native:firecrawl`。配置项**默认关闭**：

```yaml
fetch:
  timeout_ms: 15000       # 整次抓取/对象读取的总期限（默认 15000 ms）
  tavily:
    enabled: false        # 默认关闭
    timeout_ms: 5000      # 单源超时，默认 5000 ms
    # quota: ...          # 可选，与 search.tavily.quota 共享预算
  firecrawl:
    enabled: false
    timeout_ms: 5000
    # quota: ...
```

- 凭据复用 `secrets.search.tavily.api_key` 与 `secrets.search.firecrawl.api_key`（支持 `env:NAME` 引用；也兼容 `TAVILY_API_KEY` / `FIRECRAWL_API_KEY` 环境变量）。官方协议依据：[Tavily Extract](https://docs.tavily.com/documentation/api-reference/endpoint/extract.md)、[Firecrawl Scrape](https://docs.firecrawl.dev/features/scrape.md)。
- 原生源在本地能力目录中的 `sourceId` 即 `native:tavily` / `native:firecrawl`，可显式传给 `fetch` 的 `source`。

普通 URL 的抓取链路：

1. **直达内置 Web**：`web@` 引用、显式 `source: "builtin:web"` 以及插件内的 `ctx.fetch.page` 始终直接使用内置通用 Web 抓取，跳过平台插件与原生商业抓取。MCP `fetch` 的 `target` 可传普通 URL 或搜索结果引用（`web@`、`file@`、适配器 ref）；普通 URL 与 `web@` 支持 `max_chars` / `offset`，`web@` 始终直达内置 Web 且不接受 `source` / `render` 覆盖，其他对象引用不接受 `max_chars` / `offset` / `source` / `render`（返回 `FETCH_PARAM_INVALID`）。
2. **显式来源**：显式指定插件 `sourceId` 时沿用旧规则（必须已注册、启用且匹配 URL，否则 `FETCH_SOURCE_INVALID`；失败只在其他匹配插件间回退，不转交原生源或内置 Web）。显式指定 `source: "native:tavily"` / `"native:firecrawl"` 时，该源必须已启用、可用且额度未耗尽，否则返回 `FETCH_SOURCE_INVALID`、不出站也不回退；有效时优先尝试该原生源，执行失败后按分发顺序尝试其余可用原生源，最后由内置 Web 兜底。
3. **平台插件匹配优先**：未显式指定来源的普通 URL 先按原规则检查平台插件。匹配并接管后保持旧规则不变（失败只尝试其他匹配插件，不回退到原生商业抓取或内置 Web；`enabled` / `match` 抛错中止选源）。
4. **通用商业抓取与 Web 兜底**：没有平台插件接管时，按 `fetch.distribution` 顺序依次尝试已启用、有凭据、未处于配额耗尽/冷却等待中的原生源；全部失败或暂不可用后，最后由现有内置 Web 抓取（直连/FlareSolverr/浏览器回退）兜底。

能力发现与错误：

- 能力发现隐藏已禁用的原生商业搜索源与抓取源；缺少凭据或配额耗尽/冷却中的源暂不可用（`available: false`），自动链路会跳过，显式选择请以能力目录的可用状态为准。抓取目录中的启用原生源以 `native:tavily` / `native:firecrawl` 展示普通网页正文能力（能力名 `html`，提取正文并转 Markdown）。
- **回退成功只报汇总**：无论插件间接回退、原生源回退还是最终 Web 兜底成功，正文之外只返回 `errorCounts`（错误码 → 次数），不列各来源失败详情；MCP 以第二个文本块展示，Python 从返回映射读取，CLI 分行显示。
- **全部失败才详细**：全部尝试失败时按尝试顺序列出每个来源的 ID、错误码与原因，顶层错误码沿用首次失败的错误码。
- **取消与总预算**：所有插件/原生/Web 尝试共用调用方取消信号与 `fetch.timeout_ms` 整次总期限，不因回退重置。原生源 `timeout_ms` 默认 5000 ms 只约束自身，不能延长总期限；单个原生源超时记为本次尝试失败并继续后续可用路径（总期限未到）。调用方取消或总期限到达沿用 `FETCH_TIMEOUT`（文本区分取消与超时），并停止后续尝试。原生商业抓取成功直接返回正文、不写入 Web 通用缓存；回退 Web 成功沿用原 Web 缓存行为。
