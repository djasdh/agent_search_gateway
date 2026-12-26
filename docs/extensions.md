# 第三方扩展：声明、安装与后端 setup

本文说明第三方插件（extension）的 manifest、`setup` 钩子、安装/数据目录、静态适配器仓库与
`asg extensions` 命令。可运行的最小 fetch 示例见 [`examples/asg-plugin/`](../examples/asg-plugin/)。

静态适配器仓库的分发格式、摘要校验与发布规则见 [适配器仓库协议](adapter-repository-contract.md)；发现、安装、加载与 Python 调用语义见 [适配器运行时契约](adapter-runtime-contract.md)。旧的 GitHub Release 安装方式仍保留兼容。

> **只接受 V2 manifest（`asg-extension.json`，`api_version: 2`）。**
>
> V2 的 `fetch_channels` 用于派生 fetch platform；`search_engines` 可选，仅用于补搜索源展示名；
> `objects` 可声明业务对象，入口导出 `resolve` 读取（按 `manifest.id@address` 寻址）；
> 声明了 `backends` 时，插件运行时可以通过 `ctx.pluginBackends` 拿到自己安装的后端
> 目录与状态。第三方 `fetch` 实际调用总能获得只读 `ctx.signal`（调用方取消与顶层 `fetch.timeout_ms` 整次总期限合并）；
> 元数据钩子（`enabled` / `available`）与 `setup` 不注入 `signal` / 任何服务，`match(url)` 只读 URL。
> `services` 可选，元素只能是 `cache` / `index` / `http` / `fetch` / `browser` / `files` / `mcp`
> （省略或 `[]` 表示不使用，拒绝重复与未知项；只授权运行期基础设施，不改变 `provides`）。
> 仅 `runtime.search` / `fetch` / `resolve` 的实际调用按声明与可用性注入对应 `ctx.*` 句柄；元数据钩子、
> `match` 与 `setup` 不注入。API、可用性与生命周期见契约 3.6–3.8；反图临时只读 `ctx.files`（仅 `file@...` / `image_path` 输入）见 3.8。
>
> 安装、setup、卸载都不会自动重启网关；`config` / `secret` 仍会整栈重启。

## 1. 目录布局

| 路径 | 用途 | 插件可写 |
| --- | --- | --- |
| `<root>/data/extensions/<id>/` | 已安装插件目录：`asg-extension.json`（V2）与入口；V1 仓库安装另含 `adapter.json` 与 `.installation.json` 收据，使用 MCP 时还含私有 `gateway.yaml` | 否 |
| `<root>/data/extension-data/<id>/` | 插件数据目录：`state.json`、`backends.json`、`backends/<backend-id>/`、`tmp/` | 是 |
| `<root>/repositories.yaml` | 静态适配器仓库实例配置（独立于 `gateway.yaml`，不入库） | 否（由 CLI 或手工维护） |
| `<root>/gateway.yaml` | 网关配置；`extensions.<id>.config` 由 CLI 或 setup 配置 API 写入，`extensions.<id>.storage_account`、`extensions.<id>.bindings.<source>.transport` 与顶层 `plugin_cache` / `plugin_index` 由宿主显式配置 | 仅 config API |
| `<root>/secrets.yaml` | 密钥；由 `asg extensions secret` 写入 | setup 无写接口 |
| `<root>/data/source-state.sqlite` | 源配额/轮换/临时等待状态库；`source_state.persistent: true`（默认）时按需创建，`false` 使用宿主内存 | 仅网关 |
| `<root>/data/search-results.sqlite` | 搜索分页快照，按搜索 ID 和页码读取，保留 7 天 | 仅网关 |
| `<root>/data/plugin-cache.sqlite` | 插件缓存库；仅声明 `cache` 且实际使用 `ctx.cache` 时按需创建 | 仅通过 `ctx.cache` |
| `<root>/data/plugin-index.sqlite` | 插件向量索引库；仅声明 `index` 且实际调用 `ctx.index` 时按需创建 | 仅通过 `ctx.index` |

- 目录名必须等于 manifest 的 `id`。旧 V2 与旧 GitHub Release 安装继续兼容（目录存在即按既有规则加载）；V1 静态仓库安装以 `.installation.json` 收据、来源与摘要校验为准，不得静默覆盖无收据旧目录。
- 安装过程中会短暂出现 `.staging-*` 与 `.trash-*` 目录；命令结束后会清理。
  插件更新是“替换整个 `data/extensions/<id>`”，因此**可写数据必须放在
  `data/extension-data/<id>`**，否则更新会丢数据。
- `data/extension-data/<id>` 与插件安装目录分离：更新/重装插件不会删除它；
  `asg extensions remove <id>` 默认会删除它，`--keep-data` 保留。
- `asg extensions list` 遇到损坏的安装目录时只把该条标记为错误（JSON 里有 `error`
  字段），不会让整条命令失败；`backends.json` 损坏只告警并按“未安装”展示。

`bilibili`、`weibo`、`cnki` 是官方平台插件 id：核心不内置对应实现，需从适配器仓库或旧 GitHub Release 安装；安装后由扩展机制加载。它们与其他插件一样使用本文的 manifest、setup 与数据布局。

## 2. manifest

文件发现：

```text
asg-extension.json（api_version: 2）
```

安装 Release 时同样只选择 `asg-extension.json` 资产。

| 字段 | 版本 | 必填 | 规则 |
| --- | --- | --- | --- |
| `id` | V2 | 是 | 3–64 位小写字母/数字/`.` `_` `-`，首尾必须是字母或数字；安装目录名必须与它一致 |
| `name` | V2 | 是 | 显示名 |
| `version` | V2 | 是 | 语义化版本；必须与 Release tag 去掉 `v` 后一致 |
| `api_version` | V2 | 是 | 固定为 `2` |
| `provides` | V2 | 是 | 元素只能是 `"search"` / `"fetch"`；可为空数组（如仅声明对象） |
| `entry` | V2 | 是 | 单个 `.mjs` / `.js` 文件名；不能含 `/`、`\`、`..`，不能是绝对路径 |
| `description` | V2 | 否 | 人类可读摘要 |
| `config_schema` | V2 | 否 | 私有配置的 JSON Schema 子集，见第 4 节 |
| `backends` | V2 | 否 | 后端声明，见 2.1 |
| `fetch_channels` | V2 | 否 | 抓取通道声明，见 2.2 |
| `search_engines` | V2 | 否 | 搜索源声明；可选、仅用于展示，见 2.3 |
| `objects` | V2 | 否 | 业务对象声明，见 2.4；非空时入口需导出 `resolve` |
| `services` | V2 | 否 | 基础设施服务声明；可省略或 `[]`，元素限 `"cache"` / `"index"` / `"http"` / `"fetch"` / `"browser"` / `"files"` / `"mcp"`，拒绝重复与未知项；不改变 `provides` |

platform 从 `fetch_channels[].id` 前缀派生。

本版本仍按字段类型、必填项、路径安全约束与 `objects` 结构规则校验；未知字段会被忽略，但不要依赖这一点。
`api_version` 不是 `2` 的 manifest 会被拒绝，不进入运行时。唯一性、格式等规范约束的校验范围见
[Extension V2 接口契约](extension-v2-contract.md) 的 2.7 节。

### 2.1 `backends`

`backends` 只描述后端身份，不承载代码、安装命令或版本；真正安装由入口导出的
`setup(ctx)` 决定（见第 5 节）。

| 字段 | 必填 | 规则 |
| --- | --- | --- |
| `id` | 是 | 后端 ID；用于 `data/extension-data/<id>/backends/<backend-id>` 和 `backends.json` |
| `name` | 是 | 显示名 |
| `description` | 否 | 人类可读摘要 |
| `aliases` | 否 | 旧输入名；只用于兼容历史配置/密钥键 |

### 2.2 `fetch_channels`

| 字段 | 必填 | 规则 |
| --- | --- | --- |
| `id` | 是 | `platform:channel` |
| `name` | 否 | 显示名，缺省用 `id` |
| `description` | 否 | 人类可读摘要 |
| `backends` | 否 | 该通道拥有的后端 id；省略表示无外部后端 |
| `aliases` | 否 | 通道输入别名 |

### 2.3 `search_engines`

| 字段 | 必填 | 规则 |
| --- | --- | --- |
| `id` | 是 | `gateway.search:<name>` 或 `gateway.reverse_image:<name>` |
| `name` | 否 | 显示名，缺省用 `id` |
| `description` | 否 | 人类可读摘要 |

`search_engines` 可省略；声明时仅用于展示：按 `id` 匹配入口导出的 `engine` 补展示名，
运行时以入口导出的 `engine` 为准。

### 2.4 `objects`

| 字段 | 必填 | 规则 |
| --- | --- | --- |
| `type` | 是 | 对象类型；非空且同一插件内唯一 |
| `schema` | 是 | 对象数据 schema（JSON 对象）；只作声明元数据，不走 `config_schema` 校验；`schema.type` 为 `"array"`（或数组且包含 `"array"`）时必须声明 `schema.items` |
| `description` | 否 | 说明对象用途、引用参数的含义及获取方式 |
| `aliases` | 否 | 对象业务别名，字符串数组，元素不能全为空白；仅用于发现该对象 |
| `ref_syntax` | 否 | 引用模板；在能力目录中对应 `refSyntax` |
| `examples` | 否 | 引用示例，字符串数组 |

```json
{
  "objects": [
    {
      "type": "example.item",
      "description": "读取商品详情。id 是商品编号，取自商品搜索结果 ref 中 item= 后的值。",
      "aliases": ["商品详情", "产品信息"],
      "ref_syntax": "example-plugin@item={id}",
      "examples": ["example-plugin@item=123"],
      "schema": {
        "type": "object",
        "properties": { "id": { "type": "string" } }
      }
    }
  ]
}
```

- `objects` 可省略；声明非空时 `manifest.id` 不能是网关保留的 `web` / `file`。
- 对象按 `manifest.id@address` 寻址；`address` 保持原样，不做解码或规范化。
- `schema` 仅保留作对象发现元数据，不用于运行时校验，也不按 `config_schema` 解析；当前不会在 CLI/Catalog 中展示。

### 2.5 完整示例

```json
{
  "id": "example-plugin",
  "name": "Example Plugin",
  "version": "0.2.0",
  "api_version": 2,
  "description": "示例扩展",
  "provides": ["search", "fetch"],
  "entry": "index.mjs",
  "backends": [
    {
      "id": "example-cli",
      "name": "Example CLI",
      "description": "示例命令行后端",
      "aliases": ["example"]
    }
  ],
  "fetch_channels": [
    {
      "id": "example:cli",
      "name": "Example CLI",
      "description": "通过本地 CLI 抓取",
      "backends": ["example-cli"],
      "aliases": ["example"]
    }
  ],
  "search_engines": [
    {
      "id": "gateway.search:example",
      "name": "Example Search",
      "description": "示例搜索源"
    }
  ],
  "services": ["cache"]
}
```

### 2.6 `api_version`

`api_version` 固定为 `2`：platform 从 `fetch_channels[0].id` 前缀派生；`search_engines` 可选、
仅补展示名；`backends` 注入 `ctx.pluginBackends`；`objects` 声明可读取的业务对象，需要入口导出 `resolve`；
`services` 可选，声明基础设施服务后，仅在 `runtime.search` / `fetch` / `resolve` 实际调用中按声明与可用性按需注入对应 `ctx.*` 句柄，元数据钩子与 `setup` 不注入。

声明了 `backends` 的插件应在入口导出 `setup`（见第 5 节）；manifest 解析与网关加载不检查该导出，安装/更新/卸载时由 setup 阶段执行并检查（`--no-setup` 可跳过执行）。

## 3. `provides` 的语义

| 值 | 含义 | 运行时约定 |
| --- | --- | --- |
| `search` | 提供搜索源 | 从 `entry` 读取命名导出 `engine` |
| `fetch` | 提供抓取实现 | 从 `entry` 读取命名导出 `fetch` |
| `["search", "fetch"]` | 同时提供两类能力 | 同一文件可同时导出 `engine` 与 `fetch` |
| `[]` | 不提供搜索/抓取 | 仅声明 `objects` 时合法，入口需导出 `resolve` |

`provides` 同时决定运行时校验：`fetch` 必须导出带 `match` / `fetch` 函数的对象，
`search` 必须导出带 `id` / `group` / `name` / `runtime.search` / `capabilities` 的对象，
`id` 必须为 `${group}:${name}`，`runtime.kind` 只允许 `search` / `reverse_image`。`SourceCapability` 可带
`description` / `aliases` / `examples` 供本地能力目录发现（`aliases` 仅发现，不参与类别路由）。导出缺失或类型不符时，
该插件会被跳过并在日志中告警，不影响其它插件与内置实现。成功搜索返回的 `results` 是
`SearchCandidate[]`，可另带可选 `display`（详见 [`extension-v2-contract.md`](extension-v2-contract.md)）。

搜索插件自身只返回本次调用结果，不读取或修改网关的跨请求源状态：逐源配额用量、轮换游标及明确耗尽/限流等待由网关按显式 `quota`／官方默认策略管理（默认持久化于 `<root>/data/source-state.sqlite`，可切换宿主内存；详见[使用指南](usage.md)），不做健康评分或永久封禁，其他失败只影响本次请求。成功/失败结果均可带可选 `billing`（`upstreamCalls?`、`usage?[]`、`cost?{currency, amount, estimated}`）；缺项不等于零、旧计费字段不被解释为已知用量，非法项只记录诊断而不丢弃合法候选。错误由插件提供事实、网关统一归一化为标准类别；插件自报的 `invalid_request` 不冒充调用者错误，非法候选/畸形响应归 `invalid_response` → `SEARCH_UPSTREAM`；公开码与类别表见 [网关协议](gateway-protocol.md) 6.1–6.2。

网关搜索源实例（含 SearXNG 与 MCP HTTP/stdio）在 `gateway.yaml → search.sources.<id>` 显式配置，不通过插件 manifest 配置；字段与字段映射见 [网关协议](gateway-protocol.md) 1.1。旧顶层 `searxng`、`search.routing.searxng_role` 等旧入口启动即拒绝。

`setup` 是**独立于 `provides` 的可选导出**：只在 CLI 的 setup 相关操作（安装/更新/卸载及 `extensions setup`）
中由 setup worker 读取和执行，网关运行时不调用它，也不因缺少它而影响 `search` / `fetch` 加载。

`resolve` 是**独立于 `provides` 的可选导出**：manifest 声明非空 `objects` 时，入口必须导出
`resolve(address, { version?, signal }, ctx)`（实际调用总会传入 `signal`）；不声明 `objects` 时不会调用。它返回
`{ type, data, version? }`（`type` 必须在 `objects` 中声明），抛错即失败；`ctx` 含
`pluginConfig` / `pluginSecrets` / `pluginBackends`，以及 manifest 声明且可用的服务句柄（3.1 与契约 3.6–3.8），不提供宿主配置、密钥或 `logger`。
`resolve` 的 `options.signal` 用于协作取消，自有请求应响应它；`ctx` 本身不包含 `signal`。
对象读取与 URL 抓取共用顶层 `fetch.timeout_ms` 整次总期限（默认 15000 ms）：宿主总期限到期返回
`OBJECT_TIMEOUT`（`web@` 超时沿用 `FETCH_TIMEOUT`），只有真正调用方 `signal` 取消才返回 `OBJECT_ABORTED`；
插件自身抛出的异常（包括自设超时/中止）仍按原契约处理：异常对象带非空字符串 `code` 时去除首尾空白后透传为失败 `code`，
否则为 `OBJECT_RESOLVE_FAILED`。`address` 不能包含 NUL（`\u0000`），否则为 `OBJECT_INVALID_REF`。
缺失 `resolve` 或类型不符时只记录该插件加载错误，不影响其它插件。

### 3.1 `services`（基础设施服务授权）

manifest 可选 `services` 的完整清单见 [V2 契约](extension-v2-contract.md)（允许缺省或 `[]`，拒绝重复与未知服务名）；不改变 `provides` 与安装/`setup` 流程。`ctx.mcp.call` 仅允许调用 `extensions.<id>.mcp_sources` 明确列出的 MCP 来源。

| 服务 | 运行期字段 | 实际调用注入条件 | 主要能力 |
| --- | --- | --- | --- |
| `cache` | `ctx.cache` | `plugin_cache.enabled`（默认 `true`）且运行环境有内置 `node:sqlite` | 持久 JSON 缓存与单飞 `remember` |
| `index` | `ctx.index` | `plugin_index.enabled`（默认 `false`）、embedding 启用且启动探针成功、`node:sqlite` 与 `sqlite-vec` 可用 | 主动 `put` / `search` / `delete` 的对象分段向量索引 |
| `http` | `ctx.http` | 声明即按现有 `fetch` 配置可用 | 小型 HTTP 请求，返回有界读取后的标准 `Response` |
| `fetch` | `ctx.fetch` | 声明即按现有 `fetch` / `browser` 配置可用 | 通用 `page` 抓取与 `extract` 正文提取，不再分发插件 |
| `browser` | `ctx.browser` | 声明且 `browser.enabled` 开启（已装配浏览器池）；启动/渲染失败属调用错误 | 隔离 context 渲染 HTML |
| `files` | `ctx.files` | 声明即复用 fetch 产物存储/限额/GC 配置 | `put` / `download` / `get` / `openReadStream` 网络文件 |

- 仅 `runtime.search`、`fetch.fetch` 与对象 `resolve` 的实际调用注入服务；`capabilities` / `enabled` / `available` / `timeoutMs`、`match`、`setup` 不注入任何服务（也不注入 `signal`）。未声明或可用性不满足时对应字段缺省，其它服务、搜索、抓取与对象仍可正常使用。
- 各服务句柄仅当次调用有效，不得跨调用保存；持久缓存、向量索引与文件授权/元数据共用 `manifest.id + 账户` 作用域（宿主别名 `extensions.<manifest id>.storage_account` 的规则见契约 3.6）。在 `cache.remember` 的共享 loader 内，各服务默认跟随共享任务生命周期；普通调用受请求生命周期与关闭约束，详见契约 3.8 末节。
- `ctx.files` 私有读写仅限自身插件 + 账户作用域；`fetch.files_route` 开启时返回的 `url` 是公开 `/files/<sha256>` 链接（不按插件/账户鉴权，持有 URL 即可访问，关闭时没有 `url`）。
- API、索引命中字段（可直接作候选，按需将 `similarity` 显式转 `score`）、超时/取消、HTTP 安全限制与文件授权等完整规则只以 [Extension V2 接口契约](extension-v2-contract.md) 3.6–3.8 为准；插件须显式调用，未用不建库，网关分页不依赖插件缓存或索引。

## 4. 插件私有配置（`config_schema`）

插件可以在 manifest 里用可选的 `config_schema` 声明自己的配置。网关用这份 schema 校验
`gateway.yaml → extensions.<manifest id>.config`，补齐默认值，再把结果以只读对象注入
`ctx.pluginConfig`；密钥则单独走 `secrets.yaml` 与 `ctx.pluginSecrets`。

没有 `config_schema` 的 manifest 行为不变：`config` 原样透传（必须是对象），空对象不注入。

### 4.1 manifest 示例

```json
{
  "id": "example-fetch",
  "name": "Example Fetch Plugin",
  "version": "0.1.0",
  "api_version": 2,
  "provides": ["fetch"],
  "services": ["http"],
  "entry": "index.mjs",
  "config_schema": {
    "type": "object",
    "properties": {
      "enabled": { "type": "boolean", "default": true, "description": "总开关" },
      "timeout_ms": {
        "type": "integer",
        "default": 15000,
        "minimum": 1000,
        "maximum": 60000,
        "description": "插件私有上游超时（毫秒）；不替代宿主 fetch.timeout_ms 总期限"
      },
      "user_agent": { "type": "string", "description": "自定义 User-Agent；缺省用插件内置值" },
      "mode": { "type": "string", "enum": ["fast", "full"], "default": "fast", "description": "抓取模式" }
    }
  }
}
```

### 4.2 用户配置

```yaml
# gateway.yaml
extensions:
  example-fetch:            # manifest id，不是 engineId
    config:
      timeout_ms: 20000
```

- 键是 **manifest 的 `id`**（安装目录名），不是 `gateway.search:weibo` 这类 engineId。
- 逐源配额则按完整 **engineId** 写在 `extensions.<engineId>.quota`（与 `routing` 同惯例），字段与语义见[使用指南](usage.md)。
- 默认值只在运行期补齐，不写回 `gateway.yaml`；`asg extensions config` 也只落盘用户显式设置的值。
- 读取完整配置（含默认值）：`asg extensions config example-fetch`。
- 插件也可以在 setup 里通过 `ctx.config` 读写同一段配置；规则见 5.5。

### 4.3 支持的 JSON Schema 子集

根节点必须是 `type: "object"` 且声明 `properties`（可以是空对象）。每个节点支持：

`type`、`description`、`default`、`enum`、`minimum`、`maximum`、`minLength`、`maxLength`、
`items`、`properties`、`required`、`additionalProperties`。

- `type` 只能是 `object` / `string` / `number` / `integer` / `boolean` / `array`；
- `enum` 必须是非空数组，元素只能是字符串、数字或布尔值；
- 省略 `additionalProperties` 时按 `false` 处理（拒绝拼写错误与未知键）；
- 递归深度 ≤ 8（根节点算第 1 层），schema 节点总数 ≤ 256；
- 不支持 `$ref`、`pattern`、`oneOf` / `anyOf` / `allOf`、`format` 等关键字；
  出现未知关键字会直接报错，不会静默忽略；
- `default` 必须能通过该节点自己的 schema，否则 manifest 校验失败。

### 4.4 校验、默认值与失败行为

- 加载时先校验 manifest 与 `config_schema` 定义，再校验用户配置；未知键、类型错误、
  枚举越界、`required` 缺失都会让该插件**整包跳过**，只记录 error + warn，不影响其它插件与 MCP/CLI 装配。
- 配置不合法时不会 `import` 插件入口模块。
- `asg extensions config` 写前用同一套 schema 校验；失败返回 `CONFIG_INVALID`，
  **不写文件、不重启**，目标文件保持原样。
- setup 的 `ctx.config.patch` / `replace` / `unset` 同样按 schema 校验；失败不落盘。
- 读取时补默认值；`--set` / `--unset` / `--file` 写入的始终是原始用户值，默认值不落盘。

### 4.5 运行期上下文

`search` 插件（`EngineProviderContext`）、`fetch` 插件（`FetchProviderContext`）与对象 `resolve` 都会收到：

```ts
ctx.pluginConfig?: Readonly<Record<string, unknown>>; // 已补默认值并递归冻结
ctx.pluginSecrets?: Record<string, string>;           // 已解析 env:，空值不注入
ctx.pluginBackends?: PluginBackends;                  // 仅 manifest 声明 backends 时注入
// 以下服务仅在实际调用且 manifest.services 声明、可用性满足时注入（契约 3.6–3.8）：
ctx.cache?: PluginCache;
ctx.index?: PluginIndex;
ctx.http?: PluginHttp;
ctx.fetch?: PluginFetch;
ctx.browser?: PluginBrowser;
ctx.files?: PluginFiles;
ctx.mcp?: PluginMcp;
```

第三方 `fetch` 实际调用还会收到只读的 `ctx.signal`（调用方取消与顶层 `fetch.timeout_ms` 整次总期限合并）；`enabled` / `available` 等元数据钩子与 `setup` 没有 `signal` 或任何服务；`resolve` 的 `signal` 通过 `options` 传入，不在 `ctx` 上。services 句柄仅当次调用有效、不得跨调用保存；`cache.remember` 共享 loader 内各服务默认跟随共享任务生命周期，普通调用受请求生命周期与关闭约束（契约 3.8 末节）。

`pluginBackends` 只有 manifest 声明了 `backends` 才存在：

```ts
interface PluginBackends {
  readonly ids: readonly string[];   // manifest 声明的后端 id
  dir(id: string): string;           // data/extension-data/<id>/backends/<backend-id>
  state(id: string): PluginBackendState | undefined;
}

interface PluginBackendState {
  installed: boolean;
  enabled: boolean;
  version?: string;
  path?: string;
}
```

- `dir(id)` 始终返回路径（即使还没安装）；`state(id)` 读取 `backends.json`，并结合
  后端目录是否存在判断 `installed`。
- setup 安装完后端后，运行时用同一个 id 取目录；插件不需要自己拼 `data/extension-data`
  路径。
- `pluginConfig` 来自 `extensions.<manifest id>.config`；声明了 `config_schema` 时即使
  用户没写配置也会注入补齐默认值后的对象。
- `pluginSecrets` 只读 `extensions.<manifest id>.<name>`；`extensions.<engineId>.<name>` 不读取。
- fetch 的 `match(url)` **不注入配置也不读取上下文**：只能看 URL；`enabled` / `available` 只收到私有上下文（`pluginConfig` / `pluginSecrets` / `pluginBackends`），不注入 `signal` 或任何服务；`fetch` 实际调用才能读 `ctx.signal` 与按声明可用的服务句柄。
- 服务句柄仅在实际调用（`runtime.search` / `fetch` / `resolve`）且 manifest 声明对应 `services`、可用性满足时注入；元数据钩子与 `setup` 不注入，未满足时字段缺省。缓存、索引、HTTP/抓取/浏览器与文件的完整 API、可用性、超时/取消及安全边界只以 [Extension V2 接口契约](extension-v2-contract.md) 3.6–3.8 为准。
- 持久缓存、向量索引（默认关闭，需 `plugin_index.enabled`、embedding 探针成功与 `sqlite-vec`）与文件授权/元数据共用宿主作用域，可用 `gateway.yaml → extensions.<manifest id>.storage_account` 作为稳定非敏感账户别名（独立于 `.config` / secret 与 `engine.account`；多账户插件仍须把业务用户维度纳入 key/索引身份）。
- `ctx.files` 的持久读写授权按自身插件 + 账户隔离；开启 `fetch.files_route` 时返回的 `url` 属于公开的 `/files/<sha256>` 下载链接，不按账号鉴权，持有 URL 即可访问到 TTL/GC。
- 第三方 `fetch` 实际调用总能获得只读 `ctx.signal`（调用方取消与顶层 `fetch.timeout_ms` 整次总期限合并）；插件自有 HTTP / CLI 请求等应协作响应它。`fetch.timeout_ms`（默认 15000 ms）是 `fetch`、`web@`、原生商业抓取回退链与第三方对象读取共用的整次总期限，DNS、重定向、浏览器回退、插件切换、原生源切换与正文处理都不重置期限；宿主超时或调用方取消返回 `FETCH_TIMEOUT`。插件自身抛错、自设超时或主动中止视为该插件失败，仍可尝试其他匹配插件。
- 第三方扩展的配置、密钥与后端只通过 `ctx.pluginConfig` / `ctx.pluginSecrets` / `ctx.pluginBackends` 获取；基础设施只通过显式声明且可用的 `ctx.cache` / `ctx.index` / `ctx.http` / `ctx.fetch` / `ctx.browser` / `ctx.files` / `ctx.mcp`；
  `ctx.config` / `ctx.secrets` 仅供内置源使用，第三方搜索插件收到的是空对象。
  `ctx.logger` 可选，仅搜索端提供；fetch 与对象 `resolve` 不提供 `logger`。
- 对象 `resolve` 返回的 `type` 必须属于 `manifest.objects`，`data` 必须存在，请求了 `version` 时返回版本必须一致；
  宿主总期限到期返回 `OBJECT_TIMEOUT`（`web@` 超时沿用 `FETCH_TIMEOUT`），仅真正调用方取消返回 `OBJECT_ABORTED`；
  插件自身异常（含自设超时/中止）仍按原契约透传非空 `code` 或 `OBJECT_RESOLVE_FAILED`。
  失败不转交给 URL 抓取或其他插件，网关不猜测地址类型。
- 外部 `search` 入口用 `requiresV2` 声明依赖（限 `secret:<name>` 或
  `config:extensions.<manifest id>.config.<path>`），用 `enabledPathV2` 声明开关路径（指向
  `extensions.<manifest id>.config.<path>`）；所需密钥缺失时宿主强制 `available()` 返回 false。
  loader 加载时把它们归一化为内部 `requires` / `enabledPath`。
- 反图搜索插件仅在输入为 `file@...` 或 `image_path`（网关转为 `file@...`）时获得当次请求的只读 `ctx.files`：
  用 `ctx.files.get(ref)` 同步取得 `{ ref, name, contentType, size }`，用 `ctx.files.openReadStream(ref)` 读流；
  仅授权本次查询引用，结束后失效，不随共享缓存 loader 延长；输入为图片 URL 时不建立额外授权（未声明 `files` 时字段缺省）。
  同时声明 `"files"` 时始终为完整文件服务，并优先叠加本次精确授权引用，其余只读自身持久作用域。

### 4.6 密钥

```yaml
# secrets.yaml
extensions:
  example-fetch:
    api_key: env:EXAMPLE_API_KEY
```

- 密钥键固定为 `extensions.<manifest id>.<name>`；`extensions.<engineId>.<name>` 不读取。
- `asg extensions secret <id> --name <name> --stdin` 与
  `asg engines secret <engine> --name <name> --stdin` 都写 manifest id 键；
  engineId 仅用于 `extensions.<engineId>.routing`。
- 密钥**不放** `config` / `gateway.yaml`；`config_schema` 只描述非敏感配置。
- setup 没有写密钥的 API；需要密钥的后端由用户在启动网关的环境里提供（环境变量等），
  或由插件在 setup 中提示用户执行 `asg extensions secret`。

### 4.7 字段命名规范

配置字段统一 **snake_case**，优先复用核心词汇；禁止同义混用。发布后不改字段语义。

| 语义 | 统一字段 | 类型 | 避免 |
| --- | --- | --- | --- |
| 总开关 | `enabled` | boolean | `enable`、`disabled`、`active` |
| 上游根地址 | `base_url` | string | `api_base`、`endpoint`、`host` |
| 超时 | `timeout_ms` | integer | `timeout`、`timeout_sec` |
| 单次结果上限 | `limit` | integer | `max`、`count`、`page_size` |
| 分资源上限 | `<resource>_limit` | integer | `limit_<resource>` |
| 重试次数 | `max_retries` | integer | `retry`、`retries` |
| 重试退避 | `retry_backoff_ms` | integer | `backoff`、`retry_delay` |
| 缓存时长 | `cache_ttl_ms` | integer | `ttl`、`cache_seconds` |
| 字节/字符上限 | `max_bytes` / `max_chars` | integer | `max_size`、`max_length` |
| 语言 | `languages` | string[] | `lang`、`language` |
| 类别 | `categories`；单值用 `category` | string[] / string | `category_list` |
| 模式 | `mode` + `enum` | string | `type`、`kind` |
| 文件/目录 | `*_path` / `*_dir` | string | `*_file`、`*_folder` |
| 用户代理 | `user_agent` | string | `ua` |
| 密钥 | 不放 config | — | 一律走 `pluginSecrets` |

补充规则：

- 单位写进后缀（`timeout_ms`、`cache_ttl_ms`、`max_bytes`）；
- 布尔用肯定式（`enabled`，不要 `disabled`）；
- 每个字段都写 `description`；能安全默认的写 `default`；
- 每个 object 层级显式或隐式 `additionalProperties: false`；
- 同一语义只用一个名字，避免 `timeout` / `timeout_ms` 并存；
- 插件私有 `timeout_ms` 只约束插件自身上游请求，不能替代宿主顶层 `fetch.timeout_ms` 整次总期限。

## 5. setup 钩子：插件自管后端

插件入口可以额外导出一个 `setup` 函数：

```ts
export async function setup(ctx) {
  // 安装/更新/查看/卸载后端
}
```

CLI 在以下时机启动独立子进程执行它：

| 命令 | action |
| --- | --- |
| 旧式 `asg extensions install <owner/repo>...`（默认） | `install` |
| `asg extensions setup <id>` | `install` |
| `asg extensions setup <id> --status` | `status` |
| `asg extensions setup <id> --uninstall` | `uninstall` |
| `asg extensions remove <id>`（默认，先卸载后端） | `uninstall` |

`update` 是契约预留的 action：插件应像 `install` 一样幂等处理，但当前 CLI 不会主动传
`update`（升级插件仓库时传的是 `install`）。不要依赖某个 action 只出现一次。

### 5.1 上下文

```ts
interface SetupContext {
  readonly action: "install" | "update" | "uninstall" | "status";
  readonly backends: string[];          // 本次选中的 backend id
  readonly plugin: { id: string; name: string; version: string };
  readonly host: { os: "linux" | "darwin" | "win32"; arch: string };
  readonly paths: SetupPaths;

  log(message: string): void;
  progress(phase: string, detail?: string): void;

  exists(target: string): Promise<boolean>;
  mkdir(target: string, options?: { recursive?: boolean; mode?: number }): Promise<void>;
  remove(target: string, options?: { recursive?: boolean; force?: boolean }): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  copy(from: string, to: string): Promise<void>;
  readFile(file: string, options?: { encoding?: "utf8" | "base64" }): Promise<string>;
  writeFile(
    file: string,
    content: string | Uint8Array,
    options?: { mode?: number; append?: boolean },
  ): Promise<void>;
  sha256(file: string): Promise<string>;
  extract(
    archive: string,
    dest: string,
    options?: { stripComponents?: number },
  ): Promise<void>;

  download(
    url: string,
    dest: string,
    options?: { sha256?: string; headers?: Record<string, string>; label?: string },
  ): Promise<void>;
  fetchText(url: string, options?: { headers?: Record<string, string>; label?: string }): Promise<string>;
  fetchJson<T = unknown>(
    url: string,
    options?: { headers?: Record<string, string>; label?: string },
  ): Promise<T>;

  run(
    command: string,
    args?: readonly string[],
    options?: {
      cwd?: string;
      env?: Record<string, string | undefined>;
      timeoutMs?: number;
      shell?: boolean;
    },
  ): Promise<{
    code: number | null;
    signal: string | null;
    stdout: string;
    stderr: string;
    timedOut?: boolean;
  }>;

  readonly config: {
    get(): Promise<Record<string, unknown>>;
    patch(value: Record<string, unknown>): Promise<Record<string, unknown>>;
    replace(value: Record<string, unknown>): Promise<Record<string, unknown>>;
    unset(paths: string[]): Promise<Record<string, unknown>>;
  };
  readonly state: {
    read(): Promise<unknown>;
    write(value: unknown): Promise<void>;
  };
  readonly backendState: {
    read(id: string): Promise<unknown>;
    write(id: string, state: unknown): Promise<void>;
    clear(id: string): Promise<void>;
  };
}
```

`host` 刻意只有 `os` / `arch`，没有 `isWindows` 之类的派生字段；平台判断请用
`ctx.host.os`。`plugin` 与 `host` 是只读快照。`setup` 上下文不包含 `signal` 或任何基础设施服务
（不注入运行期服务）；需要网络或命令时使用上面提供的 RPC API，并为 `run` 设置合适的 `timeoutMs`。

### 5.2 路径

| 字段 | 值 |
| --- | --- |
| `paths.root` | 安装根 |
| `paths.pluginDir` | `data/extensions/<id>`，只读 |
| `paths.dataDir` | `data/extension-data/<id>`，插件唯一可写数据目录 |
| `paths.backendDir(id)` | `data/extension-data/<id>/backends/<id>` |
| `paths.tempDir` | `data/extension-data/<id>/tmp` |
| `paths.config` | `<root>/gateway.yaml` |
| `paths.secrets` | `<root>/secrets.yaml` |

- 相对路径按 `paths.dataDir` 解析；写操作（`mkdir` / `remove` / `rename` / `writeFile` /
  `extract` / 下载目标 / `copy` 目标）只能落在 `dataDir` 或 `tempDir` 内，
  且会检查真实路径，符号链接逃逸会被拒绝。`rename` 的源路径也必须是可写路径。
- `pluginDir` 只能读，不能写。

### 5.3 文件与下载

- `readFile` 默认 `utf8`，二进制用 `base64`；`writeFile` 接受字符串或 `Uint8Array`，
  会自动创建父目录，支持 `mode` / `append`。
- `mkdir` 默认 `recursive: true`；`remove` 默认 `recursive: true, force: true`。
- `sha256` 返回小写十六进制。
- `download` / `fetchText` / `fetchJson` **只接受 https**。`download` 提供 `sha256` 时，
  下载后会校验；不匹配会删除目标文件并报错。`fetchText` / `fetchJson` 也会先落临时文件再读取。
- `extract` 支持 `.tar.gz` / `.tgz` / `.zip`。`stripComponents` 只支持 tar；
  zip 会优先用 `unzip`，不可用时回退 `tar -xf`。
- `fetchJson` 返回值是 JSON 解析后的任意值，不是字符串。

### 5.4 运行子进程

```ts
const result = await ctx.run("example-cli", ["--version"], {
  cwd: ctx.paths.backendDir("example-cli"),
  timeoutMs: 120_000,
});
if (result.code !== 0) {
  throw new Error(`example-cli 安装失败：${result.stderr || result.stdout}`);
}
```

- `cwd` 按 `paths.dataDir` 解析，必须已经存在且是目录。
- `env` 与 `process.env` 合并；值设为 `undefined` 表示删除该变量。
- `timeoutMs` 默认 `600000`（10 分钟）；`0` 表示不限时。超时会先 `SIGTERM`，
  1.5 秒后 `SIGKILL`，返回 `timedOut: true`。
- `shell` 默认 `false`；只有确实需要 shell 解析时才设为 `true`。
- stdout / stderr 各最多保留 4 MiB，超过会截断并追加提示；插件应尽量输出简短日志。

### 5.5 配置写入

`ctx.config` 只操作 `gateway.yaml → extensions.<plugin.id>.config`：

- `get()`：读取当前值；缺省返回 `{}`。`gateway.yaml` 不存在会报错。
- `patch(value)`：递归合并（对象合并，数组/标量替换），返回合并后的完整配置。
- `replace(value)`：整体替换。
- `unset(paths)`：按点号路径删除，例如 `["retry.times"]`；空的父对象会被清理。
- 每次写入前都会用 manifest 的 `config_schema` 校验；校验失败会抛错，**不落盘**。
- 写入使用 YAML Document + 原子替换，尽量保留注释；不会写其他插件或顶层的配置。
- 没有 `config_schema` 时只要求值是对象。
- **不能**通过 `ctx.config` 写密钥；密钥仍走 `secrets.yaml`。

### 5.6 状态文件

- `ctx.state.read()` / `write(value)` 操作 `data/extension-data/<id>/state.json`；
  文件不存在时 `read()` 返回 `null`，`write()` 使用原子写。
- `ctx.backendState.read(id)` / `write(id, state)` / `clear(id)` 操作
  `data/extension-data/<id>/backends.json` 中按 backend id 索引的记录；
  `read` 缺省返回 `null`，`clear` 对不存在的 id 是空操作。
- `asg extensions list` 只读 `backends.json` 与后端目录是否存在，
  不会执行插件代码。建议写入 `{ installed: true, enabled: true, version, path }` 这类字段；
  状态缺失时若 `data/extension-data/<id>/backends/<backend-id>/` 存在，仍按已安装展示；
  形状不合法时按未安装展示。
- `state` / `backendState` 的值必须是可 JSON 序列化的数据，`undefined` 会被拒绝。

### 5.7 幂等与可重跑

插件作者必须假设 setup 会被反复执行：

- `install` / `update` / `status` / `uninstall` 都要能在任意当前状态下重跑；
  已满足条件时直接返回，不要重复下载或重复改配置。
- 安装前先检查目标目录/版本；下载到 `tempDir`，校验后 `rename` 到最终位置；
  失败时不要留下半个可用目录。
- `uninstall` 只删自己安装在 `backendDir(id)` 下的内容，不要把整个
  `data/extension-data/<id>` 删掉；用户数据是否保留由 CLI 决定。

一个中性的最小示例（`example-plugin`，后端 `example-cli`）：

```ts
import path from "node:path";

export async function setup(ctx) {
  const id = "example-cli";
  const target = ctx.paths.backendDir(id);

  if (ctx.action === "status") {
    const installed = await ctx.exists(target);
    if (!installed) return { installed: false };
    const state = await ctx.backendState.read(id);
    ctx.log(`example-cli 已安装：${target}`);
    return { installed: true, state };
  }

  if (ctx.action === "uninstall") {
    await ctx.remove(target, { recursive: true, force: true });
    await ctx.backendState.clear(id);
    ctx.log("example-cli 已卸载");
    return { removed: true };
  }

  // install / update：已经装好就直接复用。
  if (await ctx.exists(path.join(target, "example-cli"))) {
    ctx.log("example-cli 已存在，跳过安装");
    return { installed: true, reused: true };
  }

  await ctx.mkdir(target, { recursive: true });

  if (!(await ctx.exists(path.join(target, "example-cli")))) {
    const archive = path.join(ctx.paths.tempDir, "example-cli.tar.gz");
    await ctx.download("https://example.com/releases/example-cli.tar.gz", archive, {
      sha256: "<64 位十六进制 sha256>",
      label: "example-cli",
    });
    await ctx.extract(archive, target, { stripComponents: 1 });
    await ctx.remove(archive, { force: true });
  }

  const version = await ctx.run(path.join(target, "example-cli"), ["--version"], {
    cwd: target,
  });
  if (version.code !== 0) {
    throw new Error(`example-cli 校验失败：${version.stderr || version.stdout}`);
  }

  await ctx.backendState.write(id, {
    installed: true,
    enabled: true,
    version: version.stdout.trim(),
    path: target,
  });
  return { installed: true, version: version.stdout.trim() };
}
```

### 5.8 子进程、超时与安全边界

- setup 在**独立 Node 子进程**中运行，父进程通过 IPC 提供文件/网络/进程/配置能力；
  worker 动态 import 插件入口并调用 `setup`。
- 整次 setup 默认超时 **600000ms（10 分钟）**；超时或完成后父进程会杀掉子进程。
  插件应在自己的 `run` 里设置更细的超时，避免整次 setup 被拖死。
- `setup` 的返回值会经过 `JSON.stringify` 处理：`undefined` 转成 `null`，函数属性会被
  丢弃；循环引用、BigInt 等无法序列化的值会报错。
- 子进程只是崩溃隔离/超时/日志转发，**不是安全沙箱**。插件代码仍能使用 Node 内置能力，
  文件与网络限制只是宿主 API 的防误用边界，不是权限隔离。只安装可信来源。
- 插件不得 import 网关内部模块，也不得依赖宿主 `node_modules` 中的非内置包；
  需要第三方库时 bundle 进入口文件。

## 6. 分发、安装与发布

有两条来源：**静态适配器仓库 V1**（推荐）与**旧 GitHub Release**（保留兼容）。静态仓库的完整目录、元数据、摘要与发布顺序以[适配器仓库协议](adapter-repository-contract.md)为准；安装、加载与 Python 语义以[适配器运行时契约](adapter-runtime-contract.md)为准。

### 6.1 静态适配器仓库与本地仓库

消费端仓库配置位于独立的 `<root>/repositories.yaml`，不是 `gateway.yaml` 字段，不应提交到版本库（`.gitignore` 已忽略）。格式：

```yaml
version: 1
repositories:
  official:                 # 内置项，可显式禁用，但不能改源
    type: github
    repo: djasdh/asg-adapters
    ref: main
    enabled: true
  team:
    type: https
    url: https://example.invalid/asg-adapters
    enabled: true
  local:
    type: local
    path: /path/to/asg-adapters
    enabled: true
```

- `version` 必须为 `1`，仓库名匹配 `^[a-z][a-z0-9_-]{0,31}$`，`enabled` 缺省为 `true`。`github` 用 `repo`（`owner/name`）与 `ref`（分支/标签/提交）；`https` 用 `url`；`local` 用 `path`（相对路径按配置根解析）。
- 未配置 `official` 时使用内置定义（`github:djasdh/asg-adapters` 的 `main`）；`official` 不允许改为其他仓库。未启用仓库不参与 `discover(repository=True)`；显式指定未配置或已禁用仓库报 `REPOSITORY_NOT_FOUND`，声明不符合 schema 报 `REPOSITORY_INVALID`。
- **生产端 `asg-adapters` 或网关项目尚未发布到 GitHub 时，可先使用本地仓库**：把 `local.path` 指向本地 `asg-adapters` 检出目录（或在 CLI 添加该目录），用 `local:adapterId` 安装与 `discover(..., repository="local")` 发现，不需要先发布 GitHub Release/静态站点。发布后再改用 GitHub/HTTPS 来源或 `official`。

仓库根须按协议提供 `repository.json`、`catalog/index.json` 与 `adapters/<adapterId>/`。每个包都要提供 `adapter.json`、`asg-extension.json` 和单文件 `index.mjs`。仅当 manifest 的 `services` 含 `mcp` 时，还要提供私有 `gateway.yaml` 并在 `adapter.json.files` 列出其摘要。可选的 `README.md`、`verification.json`、`generation.json` 不进入安装目录。

**同一能力可以有不同实现。** 例如下面三种插件都通过 `provides: ["fetch"]` 声明抓取能力，在 `index.mjs` 导出带 `match` 和 `fetch` 的 `fetch` 对象。调用者统一使用 `fetch(target)`，由[抓取插件匹配规则](fetch-plugin-contract.md#provider-契约)选出实现。

| 插件如何抓取 | manifest 的 `services` | 实现与依赖 |
| --- | --- | --- |
| 调用抓取 MCP | `["mcp"]` | 用 `ctx.mcp.call` 调用私有 `gateway.yaml` 绑定的工具 |
| 调用 HTTP 接口 | `["http"]` | 用 `ctx.http.request` 请求接口，按接口约定解析结果 |
| 调用本机 CLI | 无需宿主服务时省略 | 插件自行调用命令，所需命令名写入 `adapter.json.requires.commands` |

`services: ["fetch"]` 表示插件要**使用**宿主的网页抓取与提取服务，与插件是否**提供**抓取能力相互独立。官方 `asg-adapters` 工厂目前只生成 MCP 实现。

发布前必须通过正式 ASG 校验（真实 manifest、加载/运行验证，并从正式能力目录提取 `capabilities`）；`status` 是业务实测状态（`passed`/`partial`/`failed`/`untested`），不是完整性或安全性保证。包内容变化必须提高 `version`；发布顺序见协议 3.3。

网关端配置与安装示例（CLI 全局选项 `--root` 指向安装根）：

```sh
asg --root /path/to/asg-root extensions repo add local /path/to/asg-adapters
asg --root /path/to/asg-root extensions repo list
asg --root /path/to/asg-root extensions repo update local
asg --root /path/to/asg-root extensions search --repo local "天气"
asg --root /path/to/asg-root extensions install local:open-meteo-cmer81
```

- `asg extensions repo` 子命令只管理 `repositories.yaml` 与仓库索引缓存：`asg extensions repo list`、`asg extensions repo add <name> <source> [--ref <ref>]`、`asg extensions repo remove <name>`、`asg extensions repo enable <name>`、`asg extensions repo disable <name>`、`asg extensions repo update [name]`。`<source>` 接受 GitHub `owner/repo`、HTTPS URL 或本地目录；`--ref` 仅用于 GitHub 来源。
- `asg extensions install [repo:]adapterId` 精确解析目标（省略仓库名为 `official`，不支持模糊/别名/搜索源 ID），先检查现有有效安装：同源有效安装可离线复用（不下载、不隐式升级、`changed=false`）；不会按 ID 盲复用，跨来源或不同包冲突，也不静默覆盖无收据旧目录。
- `asg extensions search --repo <name>` 从指定仓库索引发现能力，不执行包代码或探测上游；不带 `--repo` 时仍保留旧 GitHub `topic:asg-plugin` 仓库搜索。

**前提与最小脚本**：仓库已启用且适配器所需外部命令/凭据/私有绑定已准备（下例以 `open-meteo-cmer81` 为例，需要 `npx`、网络访问及可用上游；本地仓库目录按 6.1 配置）。`asg --root <root> python` 不要求 HTTP 服务先启动：

```python
ack = install("local:open-meteo-cmer81")
print(ack["id"], ack["version"], ack["changed"], ack["availability"])
if ack["availability"] == "full":
    place = fetch("open-meteo-cmer81@geocoding=Berlin")
    print(resolve(place["links"]["forecast"])["data"]["daily"])
```

Python `install` 的 `availability` 为 `"full"`（全部可用）、`"partial"`（部分可用）或 `"none"`（均不可用）。安装后用 `discover` 查看各项能力的布尔值。`asg extensions install` 只持久化，不装配运行时，JSON 中为 `loaded: false`、`availability: "none"`。Python `install` 成功返回即对当前脚本与同一 Node 宿主的后续脚本可见；`install` 返回值不能传给 `search`。完整 Python 说明见 [Python MCP 与脚本](python.md)。

### 6.2 私有 `gateway.yaml` 与用户绑定

使用 MCP 的 V1 包自带私有 `gateway.yaml`，随包安装到 `data/extensions/<id>/gateway.yaml`，不会合并进主配置。它必须是**非空映射**，只允许：

```yaml
search:
  sources:
    example_notes_api:        # 包内来源键，只在本包命名空间有效
      type: mcp
      adapter_only: true
      tool: read_note
      transport:
        type: stdio
        command: npx
        args: ["example-notes-mcp"]
extensions:
  example-notes:
    mcp_sources: [example_notes_api]   # 必须是本包 search.sources 的非空子集
```

- 顶层只允许 `search.sources` 与 `extensions.<adapterId>.mcp_sources`；来源必须 `type: mcp` 且 `adapter_only: true`，manifest 的 `services` 必须包含 `"mcp"`。来源键只在包内检查重复/引用，跨包同名互不冲突，不进入全局搜索目录。
- 用户可在主配置覆盖传输，完整替换 `transport`（不逐项合并），不改 `type` / `adapter_only` / `tool` / `timeout_ms`，也不写回磁盘主配置或包内文件：

```yaml
extensions:
  example-notes:
    bindings:
      example_notes_api:
        transport:
          type: stdio
          command: /opt/venv/bin/python3
          args: ["/opt/upstream/mcp_server.py"]
```

未知来源或非法传输报 `ADAPTER_CONFIG_INVALID`。配置与绑定在 Node 宿主装配时读取并在该进程内合成；修改后需新启动宿主进程（重启 HTTP/stdio 或新开 CLI 进程）生效，不热替换当前进程、不隐式同步到其他进程。旧 V2 与 GitHub Release 安装的主配置 `extensions.<id>.config` / `routing` / `storage_account` / `mcp_sources` 与 `secrets.yaml` 键继续兼容。

### 6.3 旧 GitHub Release 资产

一个旧式插件 Release（推荐 tag 为 `v<version>`，例如 `v0.1.0`；安装器也兼容不带 `v` 的 tag）至少包含三个资产：

| 资产 | 必填 | 说明 |
| --- | --- | --- |
| `asg-extension.json` | 是 | V2 manifest 本体（`api_version: 2`） |
| `index.mjs`（或 manifest `entry` 指定的文件名） | 是 | 单文件 ESM 产物；不能依赖同目录其它文件；可同时导出 `fetch` / `engine` / `setup` / `resolve` |
| `SHA256SUMS` | 是 | `sha256sum` 格式，必须覆盖 manifest 与 entry |

旧式 GitHub Release 生成并发布示例：

```bash
npm ci
npm run build
sha256sum index.mjs asg-extension.json > SHA256SUMS
gh release create v0.2.0 index.mjs asg-extension.json SHA256SUMS
```

旧式安装器会：

1. 解析 GitHub Release（指定版本时先查 `v<version>`，再回退到 `<version>`；否则查 `latest`）。
2. 下载 `asg-extension.json`，到 staging 并校验；缺失即失败。
3. 再下载 `entry` 与 `SHA256SUMS`。
4. 用 `SHA256SUMS` 校验 manifest 与 entry；缺失或不匹配立即失败并清理 staging。
5. 旧目录移到 `.trash-*`，staging 原子换到 `data/extensions/<id>/`；失败时回滚旧目录。
6. 安装成功后，如 manifest 声明了 `backends` 且没有 `--no-setup`，执行一次
   `setup(ctx)`（action=`install`，默认覆盖全部后端）。

所有下载地址只接受 **https**。下载复用 `scripts/install/http.mjs`，因此会自动遵循
`HTTPS_PROXY` / `https_proxy` 等代理变量。

限制：私有仓库的旧式 Release 资产按 `browser_download_url` 下载，不会额外带 GitHub Release asset API 的鉴权；私有仓库旧式安装暂不保证可用。新静态仓库按协议进行索引与摘要校验。

## 7. CLI

```text
asg extensions repo list
asg extensions repo add <name> <source> [--ref <ref>]
asg extensions repo remove <name>
asg extensions repo enable <name>
asg extensions repo disable <name>
asg extensions repo update [name]
asg extensions search [query] [--limit N] [--repo <name>]
asg extensions install <owner/repo>[@version] [--backend <id>]... [--no-setup]
asg extensions install [repo:]adapterId
asg extensions setup <id> [--backend <id>]... [--status] [--uninstall]
asg extensions list
asg extensions remove <id> [--keep-data] [--force]
asg extensions config <id> [--get [key]] [--set key=value]... [--unset key]... [--file <path>] [--describe]
asg extensions secret <id> --name <name> --stdin | --clear
```

### 7.1 `repo`

管理独立 `<root>/repositories.yaml` 与仓库索引缓存，不安装扩展、不启动或重启网关：

- `repo list`：列出仓库配置（名称、启用状态、来源类型、来源、ref）。
- `repo add <name> <source> [--ref <ref>]`：添加仓库；`<source>` 接受 GitHub `owner/repo`、`https://` URL 或本地目录。GitHub 来源可用 `--ref` 指定分支/标签/提交；本地目录便于两个项目发布到 GitHub 前验证。
- `repo remove <name>`、`repo enable <name>` / `repo disable <name>`：修改仓库配置；内置 `official` 可禁用但不能改源。
- `repo update [name]`：刷新指定或全部仓库的索引缓存（GitHub 内部锁定单一提交），输出入口数与修订；失败保留上一份有效缓存。它不会自动安装、加载或同步到已运行进程。

### 7.2 `install`

- 新目标形式 `[repo:]adapterId`：从已配置静态仓库精确安装到 `data/extensions/<id>/`，先查现有有效安装，同源命中可离线复用（不下载、不隐式升级、`changed=false`）；返回版本、摘要、依赖与 `changed` 等。`--backend` 不适用于仓库适配器安装。CLI 只写磁盘，不加载/重启正在运行的网关；下次启动的 Node 宿主按需加载（同一网关进程内的 Python `install` 会立即加载并对当前宿主后续脚本可见）。
- 旧目标形式 `owner/repo[@version]`：从 GitHub Release 安装；`@version` 可锁定版本；`--backend <id>` 可重复，只 setup 部分后端；`--no-setup` 跳过执行但仍报告后端列表。给未声明后端的插件传 `--backend`，或 id 不在 manifest 中，报 `CONFIG_INVALID`（退出码 4）。
- 旧式安装默认对 manifest 声明的**全部后端**执行 `action=install`；setup 失败时命令返回 `PLUGIN_FAILED`（退出码 1），但**插件目录保留**；修复后可运行 `asg extensions setup <id>` 重试。
- 安装完成不会自动重启网关。

旧式 `owner/repo` 安装的人类输出示例：

```text
已安装 Example Plugin (example-plugin) v0.1.0
能力: fetch
后端: example-api, example-cli
路径: /path/to/root/data/extensions/example-plugin
setup: 已完成（action=install，后端 example-api, example-cli）
重启网关后生效。
```

旧式安装 JSON（`--json`）的 `data` 包含安装结果、`backend_ids`（manifest 声明的全部 id）与 `setup` 报告；顶层不再输出兼容别名 `backends`。`setup.backends` 保留在 setup 报告内部，表示本次实际执行的后端（传 `--backend` 时为子集）。静态仓库安装结果字段见[适配器运行时契约](adapter-runtime-contract.md)。

### 7.3 `search`

- 默认搜索 GitHub `topic:asg-plugin` 仓库（旧 `search` 保留），`--limit` 最大 100。
- `asg extensions search --repo <name>` 从指定静态适配器仓库索引发现能力，输出适配器 ID、版本、实测状态、可用性与能力条目；`--limit` 最大 50；不执行包代码、不探测上游。未配置/禁用仓库、缓存不可用或声明非法按仓库错误码报错。

### 7.4 `setup`

- 对已安装插件单独执行 setup；默认 `action=install`。
- `--status` 切到 `status`，`--uninstall` 切到 `uninstall`，两者互斥。
- `--backend <id>` 可重复；未给时使用 manifest 声明的全部后端。
- 插件没有声明后端时直接报 `CONFIG_INVALID`（退出码 4），不启动子进程。
- 失败返回 `PLUGIN_FAILED`（退出码 1）；成功也不会自动重启网关。
- action 的语义由插件定义；推荐 `status` 只读并返回可读状态，`uninstall` 只删后端。
- JSON（`--json`）的 `data` 包含 `id` / `plugin_id` / `action` / `backend_ids`（本次选中并
  传给 setup 的后端）/ `ok` / `result` / `setup` 报告 / `restarted`；顶层不含 `backends`，
  实际执行列表见 `setup.backends`。

### 7.5 `list`

表格列固定为 `ID / VERSION / PROVIDES / BACKENDS / CHANNELS / ENGINES / ENTRY`。

- `BACKENDS` 每个后端渲染为 `<id>@<version>`（`backends.json` 有版本时）、
  `<id>`（已安装但无版本）或 `<id>(未安装)`；没有声明后端时显示 `-`。
- `CHANNELS` / `ENGINES` 输出 V2 manifest 的 `fetch_channels[].id` /
  `search_engines[].id`。
- 读取 `data/extension-data/<id>/backends.json`，**不执行任何插件代码**。
- 状态文件缺失按“未安装”处理；损坏时在 stderr/`reporter.info` 告警，列表仍可用。
- JSON 返回 `{ "extensions": [...] }`；每个后端条目包含 manifest 的
  `id` / `name` / `description` / `aliases`，并附加
  `installed` / `enabled`，有值时附加 `version` / `path`。
- 扩展同时返回 `fetch_channels` 与 `search_engines`。

### 7.6 `remove`

- 默认先对全部已声明后端执行 `action=uninstall`；成功后才删除插件目录。
  卸载 setup 失败时不删除插件，返回 `PLUGIN_FAILED`。
- `--force` 跳过卸载 setup，直接删除插件目录；manifest 损坏时也用它跳过。
- 插件目录删除后，默认删除 `data/extension-data/<id>`；`--keep-data` 保留。
- 不修改 `gateway.yaml` / `secrets.yaml`；`extensions.<id>.config` 与密钥会保留，
  需要时手动清理。
- 不自动重启网关。
- JSON（`--json`）的 `data` 包含卸载结果、`plugin_id` / `backend_ids`（manifest 声明的全部
  id）/ `setup`（未执行卸载 setup 时为 `null`）/ `data_removed` / `restarted`；顶层不含
  `backends`；执行卸载 setup 时，实际执行列表见 `setup.backends`。

### 7.7 `config` / `secret`

- `config`：读写 `gateway.yaml → extensions.<id>.config`。
  - 无参数：输出补齐默认值后的完整配置；
  - `--get [key]`：只输出一个字段（支持 `retry.times` 这类点号路径）；不给 key 时输出整份配置；
  - `--set key=value`：可重复，值先按 JSON 解析，失败按字符串；
  - `--unset key`：可重复；
  - `--file <path>`：用 YAML/JSON 文件整体替换配置；
  - `--describe`：列出 schema 的顶层字段（类型、必填、默认值、说明）。
- `secret`：写/删 `secrets.yaml → extensions.<id>.<name>`。值只从 stdin 读，
  末尾一个换行会被去掉；`--clear` 删除；输出不回显明文。
- 两者都是**先整体校验、再写一次文件、最后整栈重启一次**；校验失败不落盘、不重启。
  `secret` 写入的 `secrets.yaml` 权限固定为 `0600`。

### 7.8 重启矩阵

| 命令 | 自动重启 |
| --- | --- |
| `extensions repo list/add/remove/enable/disable/update` | 否，只改配置/索引缓存；不加载扩展 |
| `extensions search`（含 `--repo`） | 否，只读 |
| `extensions install [repo:]adapterId` | 否，只写磁盘；正在运行的网关进程不热加载 |
| 旧式 `extensions install` / `setup` / `remove` | 否，重启网关后生效 |
| `extensions config` / `secret` | 是，整栈重启一次 |

所有子命令都支持全局 `--json`（输出单个 result 对象）。

### 7.9 GitHub API 限流

旧式 `search` 以及私有仓库的 Release 查询会读取 `GITHUB_TOKEN`（或 `GH_TOKEN`）。静态仓库的 GitHub 来源解析同样可复用该环境变量。
未设置 token 时 GitHub 对匿名请求限制较严；遇到 403 / 429 时请设置 token 后重试：

```bash
export GITHUB_TOKEN=ghp_xxx
```

请求头固定包含 `Accept: application/vnd.github+json`、
`X-GitHub-Api-Version: 2022-11-28`、`User-Agent: asg/<version>`；有 token 时加
`Authorization: Bearer <token>`。

## 8. 安全与边界

- manifest 的 `id`、`backends[].id` 与 `entry` 都做了路径约束，安装目录不会逃出
  `data/extensions/`；setup 的写操作被限制在插件自己的 `data/extension-data/<id>`。
- 静态仓库 V1 对所有来源都以原始字节核对索引 `packageSha256` 与 `adapter.json.files` 声明的每个安装文件摘要，并校验路径/符号链接与单文件入口独立；不以提交锁定、HTTP 200 或文件存在代替摘要。安装/更新使用 staging 与原子替换，仓库缓存损坏或刷新失败保留上一份有效数据；`status` 不是完整性或安全性保证。旧式安装只接受 https 资产地址，并用 `SHA256SUMS` 校验 manifest 与 entry；setup 下载同样只允许 https，推荐始终提供 `sha256`。
- 官方 id（`bilibili` / `weibo` / `cnki`）与普通第三方 id 一样安装/卸载。
- 插件代码在网关进程内 import，**没有沙箱**；第三方插件只通过宿主注入的
  `ctx.pluginConfig` / `ctx.pluginSecrets` / `ctx.pluginBackends` 与 manifest 显式声明且可用的服务句柄
  （`ctx.cache` / `ctx.index` / `ctx.http` / `ctx.fetch` / `ctx.browser` / `ctx.files` / `ctx.mcp`）获取自身信息，不暴露宿主完整
  `settings` / `secrets` / `getSecret`。第三方 `fetch` 实际调用总能获得只读请求级 `ctx.signal`（调用方取消与
  `fetch.timeout_ms` 总期限合并），插件应协作取消自有请求；元数据钩子与 `setup` 不注入 `signal` 或任何服务。第三方搜索插件的
  `ctx.config` / `ctx.secrets` 为空对象，`ctx.logger` 可选；fetch 与对象 `resolve` 不提供 `logger`。反图仅在 `file@...` / `image_path`
  输入时获得当次只读 `ctx.files`（仅本次查询引用，不随共享缓存 loader 延长）；URL 输入不获额外授权；声明 `files` 时始终有完整文件服务并按当次授权叠加。
  插件 API 的持久缓存、向量索引与文件授权/元数据均按插件及账户作用域隔离，不向插件暴露其他插件/账户的私有读写；但 `fetch.files_route` 开启时返回的
  `url` 是公开 `/files/<sha256>` 链接，不按账号鉴权，持有 URL 即可访问（关闭时无 `url`）。`extensions.<id>.storage_account` 只是非敏感别名，不得承载密钥或登录态。
  网络服务遵循协议/凭据/SSRF/跨域重定向、非重放流式请求体与大小限制，详见契约 3.8。只安装可信来源。
- setup 在独立子进程中运行，但同样**不是安全沙箱**；它继承用户权限，可执行任意命令。
  宿主只限制通过 `ctx` API 的写入路径，不限制插件直接使用 Node 能力。
- `config_schema` / `extensions.<id>.config` **不放密钥**；密钥一律写
  `secrets.yaml → extensions.<id>.<name>`，用 `asg extensions secret --stdin` 输入，
  不进 argv、不回显。

## 9. 运行时加载

**进程模型**：磁盘 `data/extensions/<id>/`（含 V1 收据与包文件）是所有进程共享的安装事实；已加载模块与注册表只存在于 Node 宿主进程内。HTTP `/mcp` 与 `asg python --mcp` 是长期 Node 宿主，多个 Python 脚本子进程共享同一宿主状态；每个 Python 脚本本身仍是新子进程。CLI `asg python` 每次命令启动新的 Node 宿主，每次调用结束即释放加载状态。没有全局 IPC、跨进程快照、后台同步或热替换：`install` 通过的当前宿主立即使用新安装；已加载版本的更新/卸载只对下一个 Node 宿主生效；`search` / `fetch` / `resolve` / `publish` 等普通业务调用不读取仓库、不扫描安装目录、不重建注册表。

首次 MCP 会话初始化时（进程级只执行一次，此时 HTTP 监听已先启动）以及
`asg engines list|enable|disable|route|secret`、`asg categories ...` 等 CLI 命令会扫描 `data/extensions`，按需加载已安装扩展：

- `data/extensions` 目录不存在视为正常（没有已安装扩展），不报错。
- 宿主级加载器整体异常（区别于单个插件包错误）会让首次 MCP 会话初始化失败（HTTP 500，可重试）并让相关 CLI 命令明确失败，不静默降级为空扩展。
- 单个插件包（manifest 解析/校验、入口 import、导出校验等）失败只记录该插件加载错误并隔离，不影响其它插件与该次装配。

1. 发现 `data/extensions/<id>/asg-extension.json`（`api_version: 2`），
   目录名必须等于 `manifest.id`。
2. 按 manifest id 读取 `gateway.yaml → extensions.<manifest id>.config`，
   用 `config_schema` 校验并补默认值；非法配置直接跳过该插件（不 import 入口）。
3. 解析 `secrets.yaml → extensions.<id>.<name>`（只按 manifest id），解析
   `env:NAME`，空值不注入。
4. `import()` 安装目录内 `entry` 指向的文件（单个 ESM 文件，不得引用其它插件文件）。
   `setup` 导出不会在加载阶段执行。
5. `manifest.objects` 非空时读取命名导出 `resolve(address, { version?, signal }, ctx)`（不要求
   `provides` 包含 `search` / `fetch`，`provides: []` 也可）：实际调用总会传入 `signal`；读取共用
   `fetch.timeout_ms` 整次总期限（`web@` 超时 `FETCH_TIMEOUT`，第三方对象宿主超时 `OBJECT_TIMEOUT`，
   仅真正调用方取消 `OBJECT_ABORTED`；插件自身异常仍按原契约处理）。校验返回 `type` 属于 `objects`、`data` 存在、
   `version` 合法并与请求版本一致，网关补上原始 `ref`；缺少 `resolve` 或对象插件 id 重复只记录该插件
   加载错误，不影响其它插件。
6. 按 `provides` 读取命名导出：
   - `fetch`：`FetchProvider` 对象（`match` / `enabled` / `available` / `fetch`），manifest 覆盖 `id` / `displayName`
     （provider 身份统一使用 `manifest.id` / `id`；能力对象的 `capabilities[].name` 保留）；
     可选 `capabilities` 为 `{ name, description?, aliases?, examples? }[]`（省略为 `[]`，`description` / `aliases` / `examples` 可选），供本地 `search_capabilities` 发现，内部 `channels[].capabilities` 仍为字符串数组；
     旧的非空字符串数组会被拒绝。platform 优先级为入口 `platform` > `fetch_channels[0].id` 前缀 > `manifest.id`；
     实际 `fetch` 调用注入只读 `ctx.signal`（调用方取消 + `fetch.timeout_ms` 整次总期限）与按声明可用的服务句柄；
     `enabled` / `available` 只拿私有上下文，不注入 `signal` 或任何服务；`match(url)` 保持原函数；
      普通 URL 平台插件匹配优先，支持 `source` 指定优先来源；插件接管后执行失败仅尝试其他匹配插件，不转交原生商业抓取、内置抓取或浏览器；
      未匹配普通 URL 依次尝试启用的原生商业抓取源 `native:tavily` / `native:firecrawl`，最后由内置 Web 兜底；显式 native 优先，显式 `builtin:web`、`web@` 与 `ctx.fetch.page` 直达内置 Web；插件结果不写通用抓取缓存。禁用原生源在能力发现中隐藏，缺凭据或配额耗尽/冷却时暂不可用。成功回退只附 `errorCounts`，全部失败才详细列出；所有尝试共用取消与 `fetch.timeout_ms` 总期限。详见[使用指南](usage.md)与[选源与回退](fetch-plugin-contract.md#普通-url-的选源与回退)；
     宿主超时/取消返回 `FETCH_TIMEOUT`，插件自身异常仍走原契约；
   - `engine`：搜索源对象（必填 `id` / `group` / `name` / `runtime.search` / `capabilities`，
     `id` 必须为 `${group}:${name}`，`runtime.kind` 只允许 `search` / `reverse_image`）；
     用匹配的 `search_engines[].id` 的 `name` 补 `displayName`（`search_engines` 可选、仅作展示）。
     扩展入口元数据只读 `enabledPathV2`（指向 `extensions.<manifest id>.config.<path>`）与
     `requiresV2`（限 `secret:<name>` 或 `config:extensions.<manifest id>.config.<path>`），
     加载时归一化为内部 `enabledPath` / `requires`。成功结果必须为 `SearchCandidate[]`，可另带可选
     `display`；网关不双读旧网页数据项。结果可带可选 `billing`，错误由网关统一分类；插件不读写网关跨请求源状态（配额/轮换/临时等待，详见[使用指南](usage.md)）。
7. 声明了 `backends` 时，构造 `pluginBackends`（`ids` / `dir` / `state`）；
8. 注入上下文：包装 `enabled` / `available` / `fetch` / `runtime`，把递归冻结的 `pluginConfig`、
   `pluginSecrets` 与 `pluginBackends` 放进私有上下文，再传给 `FetchProviderContext` /
   `EngineProviderContext` 和对象 `resolve` 上下文。manifest 声明了哪些 `services` 就在
   `fetch` / `runtime.search` / `resolve` 实际调用按 3.1 的可用性注入对应
   `ctx.cache` / `ctx.index` / `ctx.http` / `ctx.fetch` / `ctx.browser` / `ctx.files` / `ctx.mcp`；
   `enabled` / `available` 等元数据钩子与 `setup` 不注入 `signal` 或任何服务，未满足时字段缺省，未实际使用不建库。
   第三方搜索上下文的 `ctx.config` / `ctx.secrets` 为空对象，`ctx.logger` 可选；fetch 与对象
   `resolve` 不提供 `logger`，`match(url)` 保持原函数不读上下文，反图临时只读 `ctx.files` 仅在 `file@...` / `image_path` 输入时提供且仅对本次请求有效。
   bench 正式运行期同样装配同一套扩展、对象与基础设施服务；完整 API、可用性与生命周期见
   [Extension V2 接口契约](extension-v2-contract.md) 3.6–3.8。
9. 同一批外部插件内 id 重复视为扩展自身错误；重复插件会被跳过并记录错误。
10. 单个插件包加载失败只隔离该插件并记录错误，不影响其它插件与 MCP/CLI 装配；宿主级整体异常按上文导致首次 MCP 会话初始化失败（HTTP 500，可重试）或 CLI 明确失败。
11. V1 仓库安装包在加载前校验收据与磁盘文件摘要；入口必须为单文件且不依赖包外文件。缺少 `requires.commands` / `credentials` 或必要配置时仍可加载，受影响的能力不可用，`missing` 报告三个数组（`commands` / `credentials` / `configuration`），网关不自动安装外部条件、不探测上游。注册冲突或导入失败保留已落盘安装但当前宿主注册表不变；已加载版本不允许热替换。

加载器为每个插件单独构造上下文，没有私有配置或凭据时也不会透传宿主配置或密钥树；对象 `resolve` 也
只收到自身私有信息，不提供宿主 `logger` / 配置 / 密钥；`signal` 仅在 `resolve` 的 `options` 中传入。

引擎插件的用户级覆盖进 `extensions` 段，键的语义不同：

```bash
asg engines route gateway.search:weibo --category news --hot-category news_hot
asg engines secret gateway.search:weibo --name cookie --stdin
asg extensions config weibo --set limit=20
asg extensions secret weibo --name cookie --stdin
```

- `routing` 写入 `gateway.yaml` 的 `extensions.<engineId>.routing`，只对 `gateway.search` 扩展源生效；
  类别覆盖只能绑定插件 `capabilities(ctx)` 实际声明的类别，不存在 `routing()` / `runtime.plan()` 覆盖；
- 私有配置写入 `gateway.yaml` 的 `extensions.<manifest id>.config`，运行期通过
  `ctx.pluginConfig` 注入；
- 密钥写入 `secrets.yaml` 的 `extensions.<manifest id>.<name>`，支持 `env:NAME`，
  运行期通过 `ctx.pluginSecrets` 注入；外部插件用 `requiresV2` 声明依赖（限 `secret:<name>` 或
  `config:extensions.<manifest id>.config.<path>`，loader 归一化为内部 `requires`）。
  `asg engines enable` 的依赖检查也只认 manifest id 键。

插件不得 import 网关内部模块，也不得依赖宿主 `node_modules` 中的非内置包；
需要跨进程能力时应通过 CLI / HTTP 自行实现。

插件模板见 [`examples/asg-plugin/`](../examples/asg-plugin/)，发布时请给仓库加 `asg-plugin` topic。
