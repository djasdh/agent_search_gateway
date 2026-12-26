# 网关协议

HTTP `/mcp` 默认注册 `python`，与原有 `search`、`fetch`、`search_capabilities` 等工具共用连接和认证。传入 `{"code":"print(search('量子计算', limit=3))"}` 即可调用；参数、返回结构和 stdio 接入见 [Python MCP 与脚本入口](python.md)。

本文描述统一对象与搜索协议、正式支持范围与边界。以下字段表采用协议层示意命名（snake_case）；现行运行期 TypeScript 契约使用 camelCase（如 `sourceId`、`requestId`），V2 manifest 以 `asg-extension.json` 为准，详见 [Extension V2 接口契约](extension-v2-contract.md)。

新搜索的候选、融合与当次用量观测只取决于本次请求、显式配置、源能力、外部输入和本次执行条件；只有显式传入 `page` 才按搜索 ID 读取 7 天内保存的结果。源级配额、轮换游标以及明确耗尽/限流等待由网关按显式配置管理，默认持久化于 `<root>/data/source-state.sqlite`（跨进程事务），`source_state.persistent: false` 时使用宿主内存；允许请求内排队、取消、截止、去重和连接池/重连，插件可显式使用隔离的缓存、文件和索引。配置、默认值与分发规则见[使用指南](usage.md)，厂商官方额度依据见[来源额度策略与厂商计量依据](source-quota-providers.md)。历史需求文档[无状态搜索需求](stateless-search-requirements.md)中的跨请求无状态条款已被替代。

复杂度检查、虚拟时钟和 fuzz 反例重放见[网关回归检查](testing.md)。

| 字段 | 类型 | 含义 |
|---|---|---|
| `plugin_id` | `string` | 插件标识，也是对象引用的寻址前缀；V2 中等于 `manifest.id` |
| `source_id` | `string` | 可独立参与调度的搜索源标识 |
| `category` | `string` | 搜索类别 |
| `ref` | `string` | 对象读取地址 |
| `type` | `string` | 插件声明的业务对象类型 |
| `key` | `string` | 可选的业务对象身份；跨来源共享时由候选提供（现行没有独立的 `unit_key` 字段） |
| `version` | `string` | 对象或集合的版本标识 |
| `range` | `[integer, integer]` | 原始检索文本中的行范围 |
| `request_id` | `string` | 本次网关请求标识（运行期内部指标为 `requestId`，当前不通过 MCP 搜索返回暴露） |

例如：

```json
{
  "source_id": "exa",
  "ref": "web@https://example.com/article/123"
}
```

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `plugin_id` | `string` | 是 | 唯一插件标识 |
| `name` | `string` | 是 | 显示名称 |
| `description` | `string` | 是 | 能力及使用场景说明 |
| `version` | `string` | 是 | 插件自身版本 |
| `api_version` | `integer` | 是 | 支持的协议版本 |
| `sources` | `Source[]` | 否 | 提供的搜索源 |
| `objects` | `ObjectDefinition[]` | 否 | 提供的对象类型 |
| `services` | `string[]` | 否 | 按需声明 `http`、`fetch`、`browser`、`files`、`cache`、`index`、`mcp` |

> 现行 V2 实际 manifest 为 `asg-extension.json`（`api_version: 2`）：`plugin_id` 对应 `manifest.id`，搜索源声明用 `search_engines`（仅展示，运行时以入口 `engine` 为准），对象声明用 `objects`，`provides` 仅允许 `search` / `fetch` 且可为空数组。`services` 可省略或为空数组，拒绝重复与未知项。`sources` 是协议层示意，不是当前 V2 manifest 字段。详见 [Extension V2 接口契约](extension-v2-contract.md)。
>
> 正文 JSON 示例中的字段名（如 `source_id`、`requires_query`、`default_limit`、`max_limit`）沿用协议层示意命名；现行运行期 `SourceCapability` / `RecallCapability` 使用 camelCase（`requiresQuery`、`multiCategory`、`defaultLimit`、`maxLimit`），见 [引擎 Provider 注册层](engine-provider.md)。`objects[].schema` 目前只由 loader 解析并随对象声明保留作发现元数据，不用于校验，也尚未进入 CLI/Catalog 展示面。

运行状态由网关补充：

| 字段 | 类型 | 说明 |
|---|---|---|
| `enabled` | `boolean` | 是否启用 |
| `available` | `boolean` | 当前是否可调用 |
| `reason` | `string` | 不可用原因 |

能力声明示例：

```json
{
  "plugin_id": "example",
  "name": "示例视频插件",
  "description": "搜索视频、读取视频信息及评论",
  "version": "1.0.0",
  "sources": [
    {
      "source_id": "example.video",
      "name": "视频搜索",
      "capabilities": [
        {
          "category": "video",
          "own": true,
          "requires_query": true,
          "recall": {
            "mode": "count",
            "default_limit": 20,
            "max_limit": 100
          }
        }
      ]
    }
  ],
  "objects": [
    {
      "type": "video.comment",
      "description": "视频评论集合",
      "ref_syntax": "example@video.comment={video_id}",
      "examples": [
        "example@video.comment=12345"
      ],
      "schema": {
        "type": "array",
        "items": {
          "type": "object",
          "properties": {
            "id": { "type": "string" },
            "content": { "type": "string" }
          },
          "required": ["id", "content"]
        }
      }
    }
  ],
  "services": ["http", "cache", "index"]
}
```

统一成一个搜索协议：**搜索源声明自己能搜什么，网关传递查询字符串，搜索源自行解释，返回统一的检索候选。**

## 1. 搜索源 Source

沿用已经确定的 `sources[]`。

| 字段 | 类型 | 必填 | 含义 |
|---|---|---|---|
| `source_id` | string | 是 | 独立调度的搜索源标识 |
| `name` | string | 是 | 搜索源名称 |
| `description` | string | 否 | 能力及使用说明 |
| `aliases` | string[] | 否 | 搜索源别名 |
| `capabilities` | SourceCapability[] | 是 | 搜索能力声明 |

### 1.1 显式配置 `search.sources`

搜索源实例在 `search.sources.<id>` 显式声明，键名即实例 ID；可选的 `id` 字段不替代键名。默认 `search.sources: {}`：未配置时不注册、不探测任何 SearXNG。旧顶层 `searxng`、`search.routing.searxng_role`、`search.engines` 等旧入口启动时明确拒绝并指出字段路径，不静默忽略或回退。

对于只返回文本的工具或专用抓取工具，可用 `adapter_only: true` 仅绑定传输和工具。此模式允许可选的 `timeout_ms`，禁止填写 `categories`、`input`、`output`。实例不进入搜索源目录，也不会被全局搜索调用。示例中的 `reader` 是本地插件 ID，插件需声明 `services: ["mcp"]`，在实际调用中使用 `ctx.mcp.call("article", { url })` 并将返回数据转成标准对象。

```yaml
search:
  sources:
    article:
      type: mcp
      adapter_only: true
      transport: { type: http, url: "https://example.org/mcp" }
      tool: read_article
extensions:
  reader:
    mcp_sources: [article]
```

直接参与搜索调度的普通来源仍需完整映射：

| 类型 | 字段 | 必填 | 说明 |
| --- | --- | --- | --- |
| `type: searxng` | `url` | 是 | 合法 http/https 地址；加载时去除尾部 `/` |
| | `timeout_ms` | 否 | 正整数，默认 5000 |
| `type: mcp` | `transport.type` | 是 | `http`（Streamable HTTP）或 `stdio`（本地子进程） |
| | `transport.url` | http 时是 | 合法 http/https 地址 |
| | `transport.headers` | 否 | 请求头名 → 字符串；值支持 `env:NAME`，加载时解析，缺失为空串 |
| | `transport.command` / `args` / `env` | stdio 时是/否/否 | 可执行文件非空；`args` 为字符串数组；`env` 为环境变量名 → 字符串，值支持 `env:NAME` |
| | `tool` | 是 | 只调用该工具名 |
| | `categories` | 是 | 非空且不重复的类别声明 |
| | `input.query` | 是 | 点号路径，把查询映射到工具参数 |
| | `input.limit` | 否 | 点号路径，把召回目标映射到工具参数 |
| | `output.items` | 是 | 点号路径，指向候选数组 |
| | `output.ref` / `output.text` | 是 | 点号路径，指向候选项的引用与正文 |
| | `output.score` | 否 | 点号路径，来源分 |
| | `output.billing` | 否 | 点号路径，可选计费对象 |
| | `timeout_ms` | 否 | 正整数 |
| 公共可选元数据（`searxng` / `mcp`） | `display_name` | 否 | 本地展示名；省略时 MCP 沿用实例 ID，SearXNG 沿用适配器默认展示名 |
| | `description` | 否 | 本地能力目录说明（非空字符串） |
| | `aliases` | 否 | 源别名（非空字符串数组，不能重复）；参与目录检索与源解析 |
| 可选逐源配额（`searxng` / 普通 `mcp`） | `quota` | 否 | `limit`（`-1` 不限 / `0` 禁用 / 正整数）、`period`（`daily` / `monthly` / `once`）、`retry_interval`（正整数秒，默认 86400）；语义见[使用指南](usage.md)。`adapter_only` 来源不接受 `quota`。 |

映射路径由点号分隔的段组成：段非空且不含空白，禁止 `__proto__` / `prototype` / `constructor`；只读取对象自有属性。搜索源配置均为 strict 对象，未知字段拒绝。

`display_name` / `description` 只作为本地展示与能力目录说明元数据，供 `search_capabilities` 检索与展示（见 6.3）；不改变实例键、规范源 ID、传输配置或搜索字段映射，也不触发上游请求或 MCP `tools/list`。`aliases` 除参与本地目录检索外，还进入源目录参与源标识解析：`search` 的显式 `engines`、路由与 CLI 的源引用按精确 `sourceId` 优先，其次按源名 / 源 ID / 别名大小写不敏感匹配，必须唯一命中；未知或歧义在出站前拒绝，不回退同名引擎。

正式支持范围与真实边界：

- 每个 `search.sources.<id>` 构建独立源实例，支持 `type: searxng` 与 `type: mcp`。未配置 SearXNG 时启动、健康检查、搜索与 bench 均不注册、不探测它。
- SearXNG 支持多个并存实例按 ID 隔离；显式选择实例内具名引擎写作 `<实例ID>:<引擎名>`（如 `web:google`），由该实例的 `/config` 快照校验，不按引擎名隐式回退。`/config` 探测在单次请求内按实例复用、不跨请求缓存；正文读取上限取 `fetch.max_bytes`（缺省 5 MiB），超限归 `invalid_response`。
- MCP 支持 Streamable HTTP（`transport.type: http`）与本地 stdio（`transport.type: stdio`）。每次搜索创建独立 MCP `Client` 与 transport，结束、失败或取消均关闭；仅调用配置的 `tool`。`timeout_ms` 缺省 15000 ms，并与请求剩余预算取最小值；传输不跟随 HTTP 重定向（3xx 归 `protocol_error`）、不自动重试/重连；HTTP 与 stdio 响应上限均为 4 MiB，超限归 `invalid_response`。stdio 只传配置解析后的显式 `env` 副本（SDK 固定合并少量安全默认可继承变量，如 POSIX 的 `HOME`/`LOGNAME`/`PATH`/`SHELL`/`TERM`/`USER`），`stderr` 忽略，不继承宿主其它环境变量或密钥。
- 凭据只来自配置：`transport.headers` 与 `transport.env` 的值支持 `env:NAME`，由配置加载器解析一次；环境变量缺失解析为空串。传输层直接复制已解析值，不再次读取宿主环境，也不递归解析值中的 `env:` 文本。
- MCP 输入映射只写 `input.query`（必填）与可选的 `input.limit`（有召回目标时写入），不传递任意额外工具参数。输出只读取 `result.structuredContent` 对象，不解析 `content` 自由文本：`output.items` 必须指向数组，每项由 `output.ref` 读取公开 http/https URL（可带 `web@` 前缀，拒绝凭据与其它协议）并规范为 `web@<url>`，`output.text` 必须为字符串，`output.score` 可选且为有限数字（路径存在但类型非法则整源失败）；`output.billing` 可选，先读响应根字段，缺失时取首个包含该字段的条目的值。通用映射不表达 `key` / `version` / `range` / `display` / 对象引用，也不拆分段落。
- MCP 工具 `isError: true` 归 `unknown`，不透传原始工具错误文本，但仍按配置的 `billing` 路径提取可能的费用。传输与协议分类：HTTP 401→`authentication`、403→`permission_denied`、408/504→`timeout`、429→`rate_limited`（解析有效 `Retry-After`）、500/502/503→`unavailable`、3xx→`protocol_error`、其它状态→`unknown`；缺少 tools 能力或 MCP `-32601`→`unsupported`；`-32001`→`timeout`、`-32000`→`unavailable`、`-32600`/`-32700`→`protocol_error`；传输层网络异常→`network`；未映射错误→`unknown`。最终仍由公共分类端口归一化一次，输出映射不合法或缺 `structuredContent` 归 `invalid_response`。

```yaml
search:
  sources:
    web:
      type: searxng
      url: http://127.0.0.1:8888
      timeout_ms: 5000
      display_name: Web
      description: 本地 SearXNG 实例
      aliases: [sx]
    vendor:
      type: mcp
      transport:
        type: http
        url: https://mcp.example.com/rpc
        headers:
          Authorization: "env:VENDOR_MCP_TOKEN"
      tool: lookup
      categories: [general]
      input:
        query: q
        limit: count
      output:
        items: hits
        ref: url
        text: summary
        score: weight
        billing: billing
      timeout_ms: 15000
    local:
      type: mcp
      transport:
        type: stdio
        command: node
        args: ["./vendor-mcp.mjs"]
        env:
          VENDOR_KEY: "env:VENDOR_KEY"
      tool: lookup
      categories: [general]
      input:
        query: q
      output:
        items: hits
        ref: url
        text: summary
```

## 2. 搜索能力 SourceCapability

| 字段 | 类型 | 必填 | 含义 |
|---|---|---|---|
| `category` | string | 是 | 搜索类别 |
| `own` | boolean | 否 | 是否为自有类别 |
| `requires_query` | boolean | 否 | 是否需要查询内容 |
| `multi_category` | boolean | 否 | 是否支持多类别联合搜索 |
| `recall` | RecallCapability | 否 | 召回能力 |
| `description` | string | 否 | 查询语法及使用场景 |
| `aliases` | string[] | 否 | 能力别名；仅用于本地能力目录发现（`search_capabilities`），不参与类别路由 |
| `examples` | string[] | 否 | 查询示例 |

例如：

```json
{
  "source_id": "example",
  "name": "示例搜索源",
  "capabilities": [
    {
      "category": "general",
      "description": "关键词搜索",
      "aliases": ["网页搜索", "general search"],
      "examples": ["数据库事务"]
    },
    {
      "category": "search_by_image",
      "description": "根据图片地址或文件引用搜索",
      "examples": [
        "https://example.com/image.jpg",
        "file@abc123"
      ]
    },
    {
      "category": "example_hot",
      "own": true,
      "requires_query": false,
      "description": "获取当前热榜"
    }
  ]
}
```

## 3. 对象引用与读取

### 3.1 引用寻址

对象引用形如 `<plugin_id>@<address>`：

- 按首个 `@` 分割，`plugin_id` 与 `address` 都必须非空；否则为无效引用（`OBJECT_INVALID_REF`）。第三方对象插件的 `address` 还不能包含 NUL（`\u0000`），否则同样返回 `OBJECT_INVALID_REF`。
- `address` 交给对应插件时保持原样，不做 URL 解码、大小写转换或 URL 规范化。
- 现行 V2 中 `plugin_id` 等于 `manifest.id`。网关保留 `web@` / `file@` 命名空间；第三方声明非空 `objects` 时 `manifest.id` 不能为 `web` / `file`。
- 网关不按 `address` 内容猜测插件或对象类型；失败也不转交给 URL 抓取或其它插件。

搜索和读取共用以上引用规则。搜索还要求 `web@` 后是合法 http/https URL、`file@` 后是 64 位小写十六进制 SHA256，其它前缀已注册对象插件。非法引用在分段前按来源和候选位置报告，不计入有效命中。

### 3.2 读取入口与结果

内部读取入口是抓取服务的 `resolve(ref, { version?, offset?, maxChars?, signal? })`。MCP 不单独注册 `resolve` 工具：Agent 统一调用 `fetch`，入参为 `target`（无旧 `url` 别名），可传普通 http/https URL 或对象引用（`web@…`、`file@…`、适配器 ref）；CLI `asg fetch <url|ref>` 同样把 `target` 发给 MCP。`target` 以 scheme 开头时按 URL 处理（路径、查询或 userinfo 中的 `@` 不改变 URL 路径，凭据与协议安全校验不放宽），不含 scheme 且含 `@` 时交给对象读取；空 target、畸形引用、非 http/https 协议和对象参数冲突返回明确业务错误，不静默忽略。普通 URL 与 `web@` 支持 `max_chars` / `offset`，`web@` 始终传给 `resolve` 并直达内置 Web 抓取，继续拒绝 `source` / `render`；`file@` 与其他对象拒绝 `max_chars` / `offset` / `source` / `render` 组合。Python `resolve(ref, ...)` 保留，公开 `fetch` 参数为 `target`（无旧 `url` 别名）。

结果沿用 `FetchOutcome` 外层，成功带对象字段、失败带错误码：

```ts
interface FetchResolveOutcome {
  ok: boolean;
  ref: string;
  code?: string;
  text: string;
  type?: string;
  data?: unknown;
  links?: Record<string, { ref: string; text?: string; version?: string }>;
  version?: string;
}
```

- 成功：`ok: true`，含原始 `ref`、`type`、`data`、可选 `version` 与文本 `text`。
- 失败：`ok: false`，含原始 `ref`、稳定 `code` 与 `text`。无效引用、未找到、版本不匹配、插件返回结构非法分别为 `OBJECT_INVALID_REF`、`OBJECT_NOT_FOUND`、`OBJECT_VERSION_MISMATCH`、`OBJECT_INVALID_RESULT`。`web@` 通用抓取失败沿用 `FETCH_*`。
- MCP `fetch` 读取对象引用与普通 URL 时保留紧凑文本：正文只输出对象 `text`（来自 `data`），有 `links` 时在正文后追加“关联：”并逐行列出关系名、`ref` 与可选 `text`/`version`，不重复输出 `data`/`text` 结构；成功结果标明实际使用的来源（`来源：<sourceId>`），有下一段时附 `…（内容已截断，下一段 offset=<next_offset>）`，不留空段或末尾提示。`web@` 由 `resolve` 直达内置 Web 抓取，结果不再重复携带 `data` 网页正文；`file@` 与其他对象保持原契约。失败走原生 `isError: true`，文本以 `[CODE] ` 开头。普通 URL 与 `web@` 支持 `max_chars` / `offset`；`web@` 拒绝 `source` / `render`，其余对象拒绝 `max_chars` / `offset` / `source` / `render`，均返回 `FETCH_PARAM_INVALID`。
- `fetch.timeout_ms` 是整次抓取或读取的总期限（默认 15000 ms），DNS、重定向、浏览器回退、正文处理与落盘共享预算。对象读取超时返回 `OBJECT_TIMEOUT`，其中 `web@` 沿用 `FETCH_TIMEOUT`。只有调用方取消才映射为 `OBJECT_ABORTED`。
- `web@` 直达内置通用 Web 抓取（跳过 URL 抓取插件与原生商业抓取，不提供版本）；`file@` 只读取文件存储，返回脱敏元数据与 `version`（文件 id）。
- 第三方插件声明非空 `objects` 时须导出 `resolve(address, { version?, signal }, ctx)`，`provides` 可为空数组。上下文只包含自身的 `pluginConfig` / `pluginSecrets` / `pluginBackends` 和第 7 节中已授权且可用的服务，不提供宿主配置、密钥或 `logger`。
- 插件返回 `{ type, data, version?, links? }`。`type` 必须在 `manifest.objects` 中声明，`data` 必须存在。提供的 `version` 须非空，调用方指定了版本时必须精确匹配。`links` 的值为引用记录，`collection` 的 `data.items` 为引用记录数组。翻页使用 `links.next` / `links.prev`，无需调用方构造游标。
- 插件抛出的异常（包括内部超时或中止）若带非空字符串 `code`，去除首尾空白后透传，如 `OBJECT_DENIED` / `OBJECT_DISABLED`；否则返回 `OBJECT_RESOLVE_FAILED`。

## 4. 搜索调用

统一调用：

```ts
search(query: string, options: SourceSearchOptions, ctx)
```

| 字段 | 类型 | 必填 | 含义 |
|---|---|---|---|
| `query` | string | 是 | 原始查询内容，允许空字符串 |
| `options.categories` | string[] | 是 | 本次搜索类别 |
| `options.scope` | `{ ref: string, version?: string }` | 否 | 仅在该对象内搜索。对象所属插件必须为对应类型声明 `searchable: true`，不支持、版本不符或选源冲突时拒绝，不回退到全局搜索 |
| `options.recallLimit` | integer | 否 | 单源召回目标 |
| `options.signal` | AbortSignal | 是 | 请求取消信号 |
| `ctx` | EngineProviderContext | 是 | 现有运行期上下文 |

不同业务使用完全相同的调用形式：

| category | query |
|---|---|
| `general` | `数据库事务` |
| `news` | `人工智能` |
| `images` | `日落` |
| `search_by_image` | `https://example.com/image.jpg` |
| `search_by_image` | `file@abc123` |
| `example_hot` | `""` |
| `example_comment` | `example@video=12345` |

`file@abc123` 是已注册文件读取能力的示意引用。

网关不根据查询内容猜测输入类型，由搜索源根据类别解释。现有 MCP 参数由网关入口负责映射。

源输入只来自本次请求（查询、类别、可选召回目标、取消信号）与显式配置。默认每个选中源最多启动一次，跳过不计调用；准备、排队、传输与正文读取共享请求总期限，单源不得延长。429、余额耗尽或失败只影响本次请求；连接断开可重连，但不得据此把源从后续请求计划中剔除，实例替换或重启不改变后续请求的判定。

### 4.1 显式模糊搜索

`search` 可用 `match: "fuzzy"` 近似解析 `engines` 和 `categories` 数组。优先使用精确标识；无法唯一确定时拒绝本次请求，可通过 `search_capabilities` 检查候选并改用精确标识。Python 示例：`search('pyhton', match='fuzzy', variants=['python'])`。

对普通文本查询，模糊模式会尝试规范化文本变体。也可独立指定 `variants`（最多三个非空字符串），把纠错词、别称或同义表达直接送往上游。例如 `{"query":"pyhton", "variants":["python"]}`。不同查询可能产生额外的上游调用和费用；最多追加三个变体，结果共用最终条数上限。网关不会假定上游支持特定搜索引擎的模糊查询语法。

## 5. 搜索候选 SearchCandidate

| 字段 | 类型 | 必填 | 含义 |
|---|---|---|---|
| `ref` | string | 是 | 可读取的对象引用 |
| `text` | string | 是 | 用于检索和重排的文本 |
| `ranges` | Range[] | 否 | 待分段的原始范围 |
| `range` | Range | 否 | 已分段单元的原始范围 |
| `key` | string | 否 | 业务对象身份 |
| `version` | string | 否 | 对象版本 |
| `score` | number | 否 | 来源原始分数 |

公共候选只有上述七个字段，展示信息放在 `display` 中。示例中的 `example@` 表示插件的 `manifest.id`。

`range` 和 `ranges` 互斥。行号从 0 开始，首尾均包含，LF 和 CRLF 都算一次换行。

- 两者都省略时，每个非空白行生成一个单元。空白行占行号，不独立产出命中。
- `ranges` 只选取指定范围，保留段内原文和换行。范围必须有序、不重叠且不越界；非法范围会报告来源和位置，不回退到默认分行。
- `range` 表示已分段的单元，行号指向原集合。网关不再拆分，也不按当前片段的长度重算行号。
- 以 `(key ?? ref, version, range)` 区分命中。跨源合并保留各自的原始引用；同一对象的不同版本、不同分段分别交付。`limit` 固定本次搜索的每页条数，不改变单源召回目标。
- 翻页只传 `query`（搜索 ID）及 `page`（从 1 开始的整数），不重新调用来源；同时传其他搜索参数返回 `SEARCH_INVALID`。搜索 ID 不存在或过期返回 `SEARCH_PAGE_NOT_FOUND`，页码越界返回 `SEARCH_PAGE_OUT_OF_RANGE`，存储故障返回 `SEARCH_PAGE_STORAGE`。

**普通网页搜索：**

```json
{
  "ref": "web@https://example.com/article/123",
  "text": "数据库事务隔离级别及其实现原理",
  "score": 0.92
}
```

**反向图片搜索：**

```json
{
  "ref": "example@image=123",
  "text": "山间日落，摄影作品，2025年",
  "score": 0.98
}
```

**评论集合搜索：**

```json
{
  "ref": "example@video.comment.s0b9=123",
  "version": "v7",
  "text": "第一条\n第二条上半段\n第二条下半段",
  "ranges": [[0, 0], [1, 2]]
}
```

**插件从索引召回的候选：**

```json
{
  "ref": "example@video.comment.s0b9=123",
  "version": "v7",
  "text": "第二条上半段\n第二条下半段",
  "range": [1, 2]
}
```

## 6. 搜索返回

复用 `GatewaySearchResult` 外层结构：

```ts
type GatewaySearchResult =
  | {
      ok: true;
      results: SearchCandidate[];
      latencyMs: number;
      billing?: GatewayBillingInfo;
      display?: SearchDisplay;
    }
  | {
      ok: false;
      error: GatewaySearchError;
      latencyMs: number;
      billing?: GatewayBillingInfo;
    };

interface GatewayBillingInfo {
  /** 非负整数上游调用次数。 */
  upstreamCalls?: number;
  /** 用量项：单位非空，数量有限且非负。 */
  usage?: Array<{ unit: string; amount: number }>;
  /** 费用：币种非空，金额有限且非负，估算必须显式标识。 */
  cost?: { currency: string; amount: number; estimated: boolean };
}

type SourceErrorCategory =
  | "invalid_request" | "authentication" | "permission_denied"
  | "rate_limited" | "quota_exhausted" | "timeout" | "cancelled"
  | "network" | "unsupported" | "unavailable"
  | "protocol_error" | "invalid_response" | "unknown";

interface GatewaySearchError {
  kind: "timeout" | "network" | "api" | "auth" | "invalid";
  message: string;
  category?: SourceErrorCategory;
  source?: string;
  status?: number;
  upstreamCode?: string;
  retryable?: boolean;
  retryAfterMs?: number;
  quotaExhausted?: boolean;
  networkStage?: string;
}

interface SearchDisplay {
  items?: (SearchDisplayItem | null)[];
  answers?: (string | { answer: string; url?: string })[];
  corrections?: string[];
  suggestions?: string[];
  infoboxes?: { infobox?: string; content?: string; urls?: { title?: string; url?: string }[] }[];
}

interface SearchDisplayItem {
  title?: string;
  content?: string;
  engines?: string[];
  publishedDate?: string;
  imgSrc?: string;
  thumbnailSrc?: string;
  resolution?: string;
  imgFormat?: string;
  imgSource?: string;
}
```

- 唯一公共候选是 `SearchCandidate` 的七个字段；展示字段不得混入候选列表。
- `display.items` 按 `results` 原始下标对齐（不是按 `ref`，同一引用可有多个版本或分段）；缺失或非法展示值不伪造、不补齐，只按空或丢弃处理。
- `display` 只用于渲染，不参与对象身份、去重、排序、来源排名或 `engine_boost`；展示项里的 `engines` 不能替代真实已注册源或 SearXNG 引擎标签。SearXNG 的权重标签由适配器记录自 SearXNG 响应，不采用插件自报的展示标签。
- 命中保留原始 `ref`、`range`、命中文本及适用的 `version`，网页和图片也遵循该规则。展示摘要不能替代分段命中；展示截断不改变原文、行号或排序输入。
- `source_id`、源内排名、融合分、重排分、执行状态由网关补充；各来源上报的原始名次与 `score` 保留在对应来源记录中，不被覆盖。
- 清洗后只有一个来源提供有效候选时，关闭轻量重排保留源内顺序；开启后，有分候选按 `score × engine_boost` 稳定降序排列，缺分候选保持原位。
- 至少两个来源提供有效候选时，所有类别（含反图）统一按源内名次计算融合分，缺少原始 `score` 的候选也参与。按融合分降序排列，只有 `rerank.enabled=true` 时才乘以真实来源的 `engine_boost`。同分按计划顺序、源内顺序排列。文本候选还可独立进行语义重排。
- MCP `search` 仍只交付 Markdown 文本与 `isError`（不输出 `structuredContent`）。首次搜索页尾展示搜索 ID、页码/总页数、总条数、每页条数与 7 天有效期；显式 `page` 时 `query` 传搜索 ID，只读取该页且不调用来源；省略 `page` 始终执行新搜索。Python 返回分页元数据对象，见[Python 使用说明](python.md)。

### 6.1 可选用量契约

- 成功与失败结果都可带 `billing`；源可不报告，无需实现价格接口。字段只有 `upstreamCalls`、`usage[]`、`cost` 三种（见上）；**缺项不等于零**，显式零原样保留。
- `upstreamCalls` 必须是 `0..Number.MAX_SAFE_INTEGER` 的整数；数量与金额必须有限且非负；`unit`、`currency` 非空；`estimated` 必须是布尔值。旧字段（如 `calls`、`billedCalls`、`estimatedCostUsd`、`billingKnown`）不解释为已知用量。
- 归一化纯函数（`src/search/billing.ts`）按字段校验，非法项不入账并生成 `{ field, code, sourceId? }` 诊断，保留同一 `billing` 中的合法项，不丢弃合法候选，也不改写原对象。
- 只有已调用且已终态的源参与当次汇总，每个源只计首次终态；跳过源不计，终态后的迟到重复回包不重复计量。失败可以有费用，取消不推断免费。
- 只按相同单位、相同币种、相同实报/估算口径汇总；部分已知时标明覆盖范围（`coveredSources` / `totalSources` / `complete`，以及缺失与非法源列表）。当次观测汇总不跨请求累计；源配额用量由网关 `source_state` 按显式策略单独记录（见[使用指南](usage.md)），不回写或暴露为插件账本。
- 多查询时，覆盖范围以实际进入终态的源调用为单位。同一源的原查询与变体各执行一次时，`sourceCalls` 和 `totalSources` 均为 2；即使最终命中去重为一条，也不会扣掉重复命中对应的费用。

### 6.2 错误分类与 MCP 交付

适配器只提取事实（来源 ID、类别证据、合法 HTTP 状态、脱敏有界上游码、明确的重试提示与等待时间、网络阶段、取消/期限事实）；公共分类只执行一次（`src/search/source-error.ts`），不透出原始响应体、凭据、路径或堆栈。来源自报的 `invalid_request` 不会冒充调用者参数错误，归一化为 `invalid_response`。

| 输入证据 | 标准类别 | 公开码与处理 |
| --- | --- | --- |
| 调用者参数非法、显式选源不合法 | `invalid_request` | `SEARCH_INVALID`，零出站 |
| 缺必需凭据、401、明确登录失效 | `authentication` | `SEARCH_AUTH_REQUIRED`，提示配置或更新凭据 |
| 403 且无更具体证据 | `permission_denied` | `SEARCH_AUTH_REQUIRED`，提示权限或套餐，不断言重新登录有效 |
| 429，无明确额度证据 | `rate_limited` | `SEARCH_UPSTREAM`，显示有效的 `Retry-After`；上游给出明确等待时仅临时暂跳，不永久封禁 |
| 明确余额/额度耗尽（含协议明确业务错误） | `quota_exhausted` | `SEARCH_UPSTREAM`，提示额度；仅凭 402/429 或关键词不推断；明确耗尽后网关按 `retry_interval` / `retryAfter` 记录临时等待（见[使用指南](usage.md)） |
| 期限到达、408/504、明确超时 | `timeout` | `SEARCH_TIMEOUT`，停止该调用并释放资源 |
| 调用者取消 | `cancelled` | 内部只保留取消终态，不强行向已关闭会话写错误；不映射公开码 |
| DNS、连接拒绝、TLS 失败、连接中断 | `network` | `SEARCH_UPSTREAM`，可保留安全的有界 `networkStage` |
| 明确工具不存在、能力不支持 | `unsupported` | `SEARCH_UPSTREAM`，提示检查工具或能力配置 |
| 500/502/503、进程退出 | `unavailable` | `SEARCH_UPSTREAM`，按本次路由决定是否兜底 |
| 非法 JSON、畸形 MCP 消息、协议不匹配 | `protocol_error` | `SEARCH_UPSTREAM`，不解释为无结果 |
| 结构错误、非法候选、超出读取限制 | `invalid_response` | `SEARCH_UPSTREAM`，不归咎调用者参数 |
| 无明确映射的上游错误、工具失败或异常 | `unknown` | `SEARCH_UPSTREAM`，安全兜底，不猜测可重试性 |

判定顺序：先固定本地终态（调用者取消优先于期限；到达期限对迟到结果保持终态），再看已验证的类别证据，最后按 HTTP 状态与 `unknown` 兜底。100–399 默认非终态，但明确类别证据可覆盖（HTTP 200 不覆盖业务失败）；未列状态按 `unknown`。上游 400/422 不自动等于调用者非法，402 单独不等于额度耗尽。状态码仅接受 100–599 的整数，非法值忽略。

MCP `search` 失败作为工具失败交付：`CallToolResult` 的 `isError: true`，文本首段为 `[公开码]`，并包含标准类别与可行动提示，而非 MCP 协议级错误；官方依据见 [MCP 工具结果](https://modelcontextprotocol.io/specification/2025-11-25/server/tools)（`isError` 与 `structuredContent` 在协议中分别是工具失败与结构化输出）。网关 `search` 交付 text content 与 `isError`，不输出 `structuredContent`。

多源聚合只看结果集合：存在合法结果（含合法空数组）则成功，但实际失败或应执行却未完成的源须标明不完整并逐源列出原因；全部失败且公开码相同则返回该码，公开码不同返回 `SEARCH_UPSTREAM` 并逐源列因；全部因期限未执行返回 `SEARCH_TIMEOUT`；取消优先终止请求。交换适配器、注册顺序或完成顺序不改变上述判定。

### 6.3 能力目录查询工具 `search_capabilities`

`search_capabilities` 是网关 MCP server 暴露的只读工具（`tools/call`），用于查询本地搜索、抓取和对象能力。它不调用上游业务、`tools/list` 或源预检。工具声明 `readOnlyHint: true`、`destructiveHint: false`、`idempotentHint: true`；仅在启用了可用的发现向量服务时 `openWorldHint` 为 `true`。

**输入参数：**

| 参数 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `query` | string | 否 | 可选过滤关键词，所有匹配模式下统一最多 256 字符；省略或空白时列出当前全部能力条目（受 `limit` 限制） |
| `match` | string | 否 | 匹配模式：`fuzzy`（默认）、`exact` 或 `regex` |
| `tool` | string | 否 | 能力类型过滤：`search`、`fetch` 或 `object` |
| `limit` | integer | 否 | 每页条数，1–50，省略默认 10；先筛选匹配排序去重再分页，只截断当前页 `results`，不改变 `total` |
| `page` | integer | 否 | 从 1 开始的页码，省略默认 1；空目录第 1 页可读，越界报错 |

**分页与顺序：** 先按 `query`/`tool`/`match` 筛选、匹配、排序、去重，再按 `limit`/`page` 分页；返回 `structuredContent: { page, page_size, total, total_pages, results }`，空目录第 1 页返回空 `results` 且 `total_pages: 1`。页码越界时工具返回 `isError: true`，文本包含 `[CAPABILITY_PAGE_OUT_OF_RANGE]` 及请求页码、总页数、总条数，不返回 `structuredContent`。该工具仅查询本地目录，不支持仓库发现或聚合视图。

**匹配模式：**

- `fuzzy`（默认）：按能力项融合 Fuse.js 拼写近似、BM25 词项匹配与可选的向量语义检索。可以传入业务问句，不必事先知道源名。匹配是候选建议，不会自动安装或调用命中的工具。
- `exact`：忽略大小写并按 NFKC 归一化后，与字段完整内容相等才命中，不做子串匹配。
- `regex`：按 `iu` 标志使用正则匹配；模式长度受 `query` 的 256 字符上限约束，单次执行限时 50ms。
- 空白 `query` 按稳定顺序列出目录条目。基础检索无需模型。仅在显式打开 `embedding.enabled` 与 `embedding.discovery` 后，已启动的宿主才会把模糊查询和能力元数据送到配置的向量服务。可使用[本地 E5 服务](../scripts/local-embedding/README.md)或现有向量服务。不可用时仍可进行文本检索；冷启动的只读仓库查询不初始化服务。

**检索范围：**

- `search`：搜索源名、源 ID、源别名、类别及类别别名、类别说明、源说明、能力说明、能力别名与示例。
- `fetch`：抓取 provider 的 ID、展示名、别名、说明，以及其能力对象的 `name` / `description` / `aliases` / `examples`。
- `object`：按插件和所声明的对象类型发现可读对象，仅列当前宿主**已加载**插件声明的类型（不扫描未加载/未启用插件）；`searchable` 表示插件声明该类型可作为搜索范围，不保证任意引用均存在。`web@` / `file@` 由内置能力直接读取，不依赖对象目录，可直接用 `fetch` 读取。
- 结果按能力项去重（`search` 按 `(sourceId, category)`，`fetch` 按 `(sourceId, capability.name)`）；`total` 为匹配总数（分页前），`results` 为当前页条目。可用（`available`）项与精确命中优先，其后按匹配分及稳定的 `sourceId` / 类别或能力名排序，不依赖注册顺序。

**本地元数据来源：**

- 配置的 MCP / SearXNG 源：`search.sources.<id>` 的 `display_name`、`description`、`aliases`（见 1.1）。
- V2 扩展源：`asg-extension.json` 的 `manifest.search_engines[].description`，入口导出的 `displayName` / `description` / `aliases`（缺省按 [Extension V2 接口契约](extension-v2-contract.md) 回退），以及 `capabilities(ctx)` 中各类别的 `description` / `aliases` / `examples`（`aliases` 仅用于目录发现，不参与类别路由）。
- 内置搜索 provider 的 `displayName` / `description` / `aliases` 与 `capabilities(ctx)` 声明，以及原生类别定义的名称、别名与说明。
- 抓取 provider：本地通用抓取 `sourceId: "builtin:web"` 的能力（`html` / `text` / `pdf` / `binary`，见 `src/fetch/capabilities.ts`）、已加载 V2 fetch 扩展的可选 `capabilities`，以及已启用的原生商业抓取源 `native:tavily` / `native:firecrawl`（禁用原生源隐藏，缺凭据或配额耗尽/冷却时暂不可用标记为 `available: false`）。扩展入口 `capabilities` 可省略，元素为 `{ name, description?, aliases?, examples? }`；`description`、`aliases`、`examples` 均可选，内部 `FetchChannel.capabilities` 仍为字符串数组。抓取默认按 URL 分发，也可用 `source` 指定优先来源的精确 `sourceId`；普通 URL 的插件匹配、原生商业抓取顺序与 Web 兜底见[使用指南](usage.md)。

**返回：**

结果同时提供 `structuredContent`（`outputSchema` 为 `{ page, page_size, total, total_pages, results }`）和 `content` 中单个 `text` 块（面向 Agent 的精简文本摘要；列出总数、页码/总页数、每页条数与当前显示条数、各命中项的工具/源/类别或能力/用途/可用性，以及 `search` 与 `fetch` 的选源提示，**不回显 `query` 原文**；超出文本预算时省略其余条目并提示查看 `structuredContent`）。每个结果项为：

| 字段 | 类型 | 必填 | 含义 |
| --- | --- | --- | --- |
| `tool` | string | 是 | 能力类型：`search`、`fetch` 或 `object` |
| `sourceId` | string | 是 | 搜索源标识、抓取 provider ID 或对象命名空间。仅搜索源标识可直接填入 `search` 的 `engines` 数组 |
| `displayName` | string | 是 | 源或 provider 展示名（最多 500 字） |
| `description` | string | 否 | 源或 provider 说明（最多 500 字） |
| `available` | boolean | 是 | 当前本地目录判定可用（已启用、可用且无跳过原因；非上游实时探测） |
| `capability` | object | 是 | 能力项；字段随 `tool` 不同，见下表 |

`capability` 形状：

| `tool` | 字段 |
| --- | --- |
| `object` | `type`、`searchable` 与可选的 `description`、`aliases`、`refSyntax`、`examples`，来源为 V2 对象声明，别名只用于发现 |
| `search` | `{ category, requiresQuery, description?, aliases?, examples? }` |
| `fetch` | `{ name, description?, aliases?, examples? }` |

- `search` 的 `capability.category` 可直接填入 `search` 的 `categories` 数组（如 `["general"]`），或按现有规则配合 `sourceId` 限定；`capability.description` 为该能力声明的说明（能力未提供说明时可回退到类别定义说明）。分页时使用 `page` 继续读取后续页；超过 50 项时需按页枚举，没有搜索 ID 或额外快照。
- `fetch` 的 `capability.name` 仅用于发现。普通 URL 优先匹配平台插件，显式插件来源沿用旧规则；插件未接管时依次尝试启用的原生商业抓取源（`native:tavily` / `native:firecrawl`），最后内置 Web 兜底；显式 `native:` 来源优先，显式 `source: "builtin:web"`、`web@` 与 `ctx.fetch.page` 直达内置 Web。回退成功只附 `errorCounts`，全部失败才逐项报告；所有尝试共用取消与 `fetch.timeout_ms` 总预算。详见[使用指南](usage.md)与[普通 URL 的选源与回退](fetch-plugin-contract.md#普通-url-的选源与回退)。
- `search` 的 `capability.aliases` 仅用于本地能力目录发现，不参与类别路由；`fetch` 的 `aliases` 同属能力元数据。

只输出上述白名单字段。公开展示/说明文本及 fetch 能力名（`displayName`、`description`、`capability.name`、`capability.description`、`capability.aliases`、`capability.examples`）会清洗敏感信息并受长度/条数限制（单字段或单条示例最多 500 字，`examples` 最多 10 条）；但 `sourceId`、搜索 `category` 及搜索源路由 `aliases` 等标识/路由字段原样保留、不被脱敏覆盖，确保结果可直接传回 `search`。`query` 原文不回显在文本或结构化结果中；不返回 `provider` / `account` / `authHint` / `requires` / `skipReason` / `recall` 或密钥配置。查询失败时返回 `isError: true` 和固定提示 `能力目录查询失败，请检查配置或稍后重试。` 文本，不返回 `structuredContent`；页码越界时文本明确提示 `[CAPABILITY_PAGE_OUT_OF_RANGE]` 与页码范围。

示例（`arguments: { "query": "热榜", "limit": 5 }`）：

```json
{
  "structuredContent": {
    "page": 1,
    "page_size": 10,
    "total": 1,
    "total_pages": 1,
    "results": [
      {
        "tool": "search",
        "sourceId": "gateway.search:example",
        "displayName": "示例搜索",
        "description": "示例源本地说明",
        "available": true,
        "capability": {
          "category": "example_hot",
          "requiresQuery": false,
          "description": "获取当前热榜",
          "aliases": ["热榜"],
          "examples": ["今日热榜"]
        }
      }
    ]
  },
  "content": [
    {
      "type": "text",
      "text": "共 1 条能力，第 1/1 页，每页 10 条，本页显示 1 条；search：sourceId→engines、capability.category→categories；fetch 按 URL 自动分发，可用 sourceId→source 指定优先来源。\n- [搜索] gateway.search:example（示例搜索）｜类别 example_hot｜需关键词 否｜可用 是｜用途：示例源本地说明；获取当前热榜"
    }
  ]
}
```

**与 MCP 标准 `tools/list` 的区别**：`tools/list` 是 MCP 客户端发现网关自身暴露工具定义的协议方法（返回 `search` / `fetch` / `health` / `search_capabilities` 等工具的 `inputSchema` 等协议元数据）；`search_capabilities` 只是通过 `tools/call` 调用的网关只读工具，返回搜索源/类别与抓取能力目录，不返回 MCP 工具 schema，也不会自动枚举或转发上游 MCP 源的 `tools/list`。

---

整个搜索协议的核心就是：

```text
输入：query + categories + recallLimit + 可选 language / safesearch + signal
输出：ref + text + 可选定位信息与展示字段
```

搜索源内部使用商业 API、网页抓取、App 接口、私有后端还是本地向量索引，均由搜索源自行决定。

## 7. 基础设施协议

插件在 V2 manifest 的 `services` 中声明所需服务。仅 `runtime.search`、`fetch.fetch`、对象 `resolve` 实际调用时注入，未声明或不可用的服务字段缺省。元数据钩子与 `setup` 不获得服务。`provides: ["fetch"]` 表示接管 URL，`services: ["fetch"]` 表示使用通用抓取，两者独立。

| 服务标识 | 调用入口 | 能力 | 可用条件 |
|---|---|---|---|
| `http` | `ctx.http` | 基础 HTTP 请求 | 已装配网络服务 |
| `fetch` | `ctx.fetch` | 网页抓取、正文提取 | 已装配网络服务 |
| `browser` | `ctx.browser` | 隔离渲染 | 本地浏览器池已启用 |
| `files` | `ctx.files` | 下载、存储、读取 | 已装配 `FetchStore`；反图另有临时只读授权 |
| `cache` | `ctx.cache` | 持久缓存 | `plugin_cache.enabled` 且内置 SQLite 可用 |
| `index` | `ctx.index` | 对象分段向量索引 | `plugin_index.enabled`、Embedding 探针成功且内置 SQLite 与 `sqlite-vec` 可用 |

调用结束、取消或运行期关闭时，宿主收回句柄并中止未完成的操作。`cache.remember` 内调用的服务跟随共享加载任务；反图输入的读取授权仅限本次请求。缓存、索引与持久文件授权共用 `manifest.id` + 账户作用域，生命周期各自独立。账户别名与缺省指纹规则见 [Extension V2 接口契约](extension-v2-contract.md) 3.6 节。

### 7.1 HTTP

```ts
const response = await ctx.http.request(url, options)
```

| 字段 | 类型 | 必填 | 含义 |
|---|---|---|---|
| `url` | string | 是 | 请求地址 |
| `method` | string | 否 | 请求方法，默认 GET |
| `headers` | HeadersInit | 否 | 请求头 |
| `body` | BodyInit | 否 | 请求内容 |
| `timeoutMs` | integer | 否 | 请求超时 |
| `signal` | AbortSignal | 否 | 取消信号 |

`options` 可省略。响应体按 `fetch.max_bytes` 有界读取，返回标准 `Response`，包括非 2xx 响应，由插件自行解析。最多跟随 5 次重定向，逐跳检查协议、URL 凭据及私网限制；跨源不转发凭据和请求体。

网络请求、抓取、渲染和下载均受宿主请求取消与剩余期限约束。`timeoutMs` 可进一步缩短 `fetch.timeout_ms`，`signal` 可额外取消本次操作；DNS、重定向与响应体读取不重置期限。

### 7.2 抓取与浏览器

复用现有抓取和浏览器实现。

| 接口 | 输入 | 返回 |
|---|---|---|
| `ctx.fetch.page` | `url, { render?, maxChars?, timeoutMs?, signal? }?` | `Promise<string>`，网页、文本或 PDF 正文 |
| `ctx.fetch.extract` | `html, baseUrl?` | `Promise<string>`，本地提取 Markdown，不发请求 |
| `ctx.browser.render` | `url, { timeoutMs?, signal? }?` | `Promise<string>`，隔离上下文渲染的 HTML |

`page` 直接调用内置通用 Web 抓取，跳过插件选择与原生商业抓取；`render` 可选 `auto`（默认）、`never`、`always`。插件页面渲染使用本地浏览器，不与其他调用共享页面、Cookie 或站点存储。需要下载二进制文件时显式使用 `files.download`。

### 7.3 文件管理

```ts
const remote = await ctx.files.download(url, { name, headers, timeoutMs, signal })
const local = await ctx.files.put(bytes, { name, contentType })
const metadata = ctx.files.get(ref)           // 同步，未授权或不存在时为 undefined
const stream = ctx.files.openReadStream(ref)  // 同步，Readable | undefined
```

文件记录：

| 字段 | 类型 | 含义 |
|---|---|---|
| `ref` | string | 文件对象引用 |
| `name` | string | 文件名称 |
| `contentType` | string | MIME 类型 |
| `size` | integer | 文件字节数 |
| `url` | string | 可选的网关下载地址；关闭 `fetch.files_route` 时省略 |

`download` 使用 GET，第二个参数及其各字段可选。`put` 接受非空 `Uint8Array`，`name` 可选。两者均受 `fetch.max_download_bytes` 限制，返回 `file@<SHA256>` 文件记录。`ctx.files` 只允许读取当前插件及账户保存过的文件。反图搜索另可读取请求授权的单个输入引用，即使未声明 `files` 也可调用这两个只读方法。插件不会获得宿主路径。

网关下载地址沿用 `/files/<id>` 路由，持有该链接即可下载。该路由不识别插件账户，可用 `fetch.files_route: false` 关闭；关闭后通用抓取与插件返回的二进制产物仍落盘并给出 `file@` 引用，内联 `data:` 图片不落盘。抓取产物元数据写入失败即失败，不返回不可用的下载链接或 `file@` 引用。

### 7.4 持久缓存

完整契约见 [Extension V2 接口契约](extension-v2-contract.md) 3.6 节；核心 API 为异步 `get` / `set` / `delete` / `remember`：

```ts
ctx.cache.get(key)                     // Promise<unknown | undefined>；未命中 undefined
ctx.cache.set(key, value, ttlMs)       // Promise<void>
ctx.cache.delete(key)                  // Promise<void>
ctx.cache.remember(key, ttlMs, loader) // Promise<unknown>
```

同一运行期内，同作用域同键并发冷加载共享首次 `loader` 与 TTL，等待者独立取消或超时。使用自有客户端时，`loader` 应传递宿主提供的 `sharedSignal`。全部等待者退出后，迟到结果不得写入。已提交数据可跨会话与重启复用。

### 7.5 向量索引

```ts
await ctx.index.put(candidate)                    // 整对象提交；成功后立即可查
const hits = await ctx.index.search(query, limit) // limit 为 1–1000 的整数
await ctx.index.delete(identity)                  // identity = key ?? ref
```

**写入字段**复用 `SearchCandidate`：

| 字段 | 类型 | 必填 | 含义 |
|---|---|---|---|
| `ref` | string | 是 | 对象引用 |
| `text` | string | 是 | 索引正文 |
| `ranges` | Range[] | 否 | 分段范围 |
| `range` | Range | 否 | 已分段单元的原始位置，与 `ranges` 互斥 |
| `key` | string | 否 | 业务对象身份 |
| `version` | string | 否 | 对象版本 |

**查询返回：**

```json
[
  {
    "ref": "example@video.comment.s0b9=123",
    "version": "v7",
    "range": [1, 2],
    "text": "第二条上半段\n第二条下半段",
    "similarity": 0.936
  }
]
```

- `plugin_index.enabled` 默认关闭。开启后，索引与当次语义重排复用 `embedding` 客户端，插件只应提交允许发送给该模型的检索文本。关闭索引不影响语义重排，关闭向量服务仍可使用其他服务及非向量排序。
- 每次 `put` 按 `key ?? ref` 替换该对象的全部分段，空分段集会清空旧命中。失败保留先前提交的版本。入库复用第 5 节的候选校验与分段规则，不保存来源 `score`。`delete` 按同一身份删除全部分段。
- `search` 只返回本作用域内的命中，保留原始 `ref`、`text`、`range`、可选 `key` 和 `version`，按余弦相似度降序。插件决定是否把命中作为当次候选交给网关。例如 `hits.map(({ similarity, ...unit }) => ({ ...unit, score: similarity }))`，已有 `range` 不会再分段。

### 7.6 插件私有后端

完整沿用 V2：

```ts
setup(ctx)

ctx.pluginBackends.ids
ctx.pluginBackends.dir(id)
ctx.pluginBackends.state(id)
```

插件可以通过现有安装机制交付专用客户端、SDK、独立程序及私有服务，并与上述公共基础设施混合使用。

## 8. 基础设施数据流转图

网关只排序当次返回的候选，不自动写入或召回历史索引。分页快照与 `source_state` 管理的源配额用量、轮换游标和临时等待分开存储（见[使用指南](usage.md)）。正式服务和 bench 共用运行期装配；插件服务不增加 MCP 工具或参数。

```mermaid
flowchart TD
    A["Agent"] <-->|MCP| G["网关"]
    G <--> P["协议层"]
    P <--> S["商业源 / 插件 / SearXNG"]

    S <-->|请求 / 响应| HTTP["HTTP"]
    S <-->|URL / 正文| Fetch["通用抓取"]
    S <-->|文件引用 / 文件流| File["文件管理"]
    S <-->|私有键 / 数据| Cache["持久缓存"]
    S <-->|检索候选 / 索引命中| Index["向量索引"]

    Fetch --> HTTP
    Fetch --> Browser["浏览器"]
    Fetch --> Extract["正文提取"]
    G -->|通用抓取的二进制产物| File
    File -->|下载| HTTP

    File <--> Disk[("文件系统")]
    Cache <--> SQLite[("SQLite")]
    Index <--> SQLite
    Index <--> Vec[("sqlite-vec")]

    Index <-->|文本 / 向量| Embed["Embedding"]
    G --> Rank["统一重排"]
    Rank <-->|文本 / 向量| Embed
```

### 8.1 向量索引怎么实现

`src/extensions/vector-index.ts` 负责请求与向量生成，`src/search/embedding/store.ts` 管理 `data/plugin-index.sqlite`。仅在首次显式操作时打开持久库。

```mermaid
flowchart LR
    A["写入候选"] --> B["统一分段"]
    B --> C["分段正文与定位信息"]
    C --> DB[("SQLite")]
    C --> E["Embedding"]
    E --> V[("sqlite-vec")]

    Q["查询文本"] --> E
    V -->|相似度检索| DB
    DB --> R["原始分段 + 相似度"]
```

SQLite 保存：

| 字段 | 含义 |
|---|---|
| `id` | 分段内部标识 |
| `scope` | 插件及账户作用域 |
| `identity` | `key` 或完整 `ref` |
| `ref` | 对象引用 |
| `version` | 对象版本 |
| `start_line` | 起始行 |
| `end_line` | 结束行 |
| `text` | 原始分段正文 |
| `content_hash` | 分段原文的 SHA256，用于关联和复用向量 |

`sqlite-vec` 按作用域、模型兼容性和维度隔离向量表，先隔离再取最近邻。同一正文可以对应多条不同位置的命中。

- 写入：申请持久写入代次，按指纹复用已有向量，在事务外批量生成缺失向量。提交前复核代次与期限，在短事务中替换正文和向量。
- 查询：将查询文本向量化，执行 KNN，按指纹关联 SQLite 取回原始分段。
- 删除：推进代次，删除正文和不再引用的向量，迟到任务无法恢复旧对象。
- 重建：模型、端点、维度、前缀、输入长度或文本处理规则变化后，下次显式查询使用本作用域已保存的原文补齐向量。只更新仍匹配已提交代次的记录，不重新抓取网站。

### 8.2 缓存怎么实现

SQLite 持久化数据（`data/plugin-cache.sqlite`），进程级 `Map` 合并同一运行期内相同作用域和键（`scope + key`）的在途冷加载任务。

```mermaid
flowchart LR
    A["cache.remember"] --> C{"Map 中相同 scope + key 在途任务存在"}
    C -->|是| D["等待已有任务"]
    C -->|否| B{"SQLite 有效缓存"}
    B -->|命中| R["返回数据"]
    B -->|未命中| E["注册任务并执行 loader"]
    E -->|成功| F["写入 SQLite"]
    F --> R
    D --> R
```

缓存表：

| 字段 | 含义 |
|---|---|
| `scope` | 作用域摘要（插件 + 账户别名或私有配置/密钥指纹） |
| `key` | 插件私有键 |
| `value` | JSON 序列化数据 |
| `expires_at` | 过期时间 |
| `size_bytes` | JSON UTF-8 字节数 |
| `last_access_at` | 最近访问时间 |
| `access_seq` | 单调递增访问序号，LRU 淘汰顺序 |

- 联合主键：`scope + key`；SQLite 触发器仅维护 `cache_meta` 的全库字节数与条目数，`next_seq` 由每次写入和读取命中时的显式递增语句更新。
- `last_access_at` 记录访问时间，LRU 顺序另由 `access_seq` 判定；SQLite 同步短事务写入。
- 首次使用按需打开数据库（未使用不建库），首次打开与定期 GC 按 TTL 和 LRU 清理；缓存与向量索引独立管理。

### 8.3 文件怎么实现

直接复用现有 `src/fetch/store.ts` 的 `FetchStore`。

```mermaid
flowchart LR
    A["HTTP 下载"] --> F["FetchStore"]
    B["通用抓取"] --> F
    C["插件提交文件"] --> F

    F -->|SHA256 去重| D[("本地文件系统")]
    F --> M["文件元数据"]
    M --> R["file@引用"]

    R -->|读取| F
    F -->|文件流| Consumer["调用方"]
```

沿用现有存储结构：

```text
data/downloads/
└── ab/
    ├── abcd...1234.jpg
    └── abcd...1234.json
```

- 文件内容使用 SHA256 去重。
- 侧车记录公共文件元数据及各作用域的授权、名称与类型；相同内容共享物理文件。
- 文件引用关联访问范围和实际文件。临时反图输入不会因此获得持久授权。
- 支持流式读取。
- 各作用域的授权从本作用域最近一次成功保存起计时，到 `fetch.download_ttl_ms` 即失效。物理文件复用现有 TTL 和容量清理机制。

### 8.4 组件之间的依赖关系

| 组件 | 依赖组件 | 输出 |
|---|---|---|
| HTTP | 网络 | 响应数据 |
| 通用抓取 | HTTP、浏览器、正文提取、文件管理 | 正文或文件 |
| 文件管理 | HTTP、文件系统 | 文件引用、元数据、文件流 |
| 持久缓存 | SQLite、进程内任务表 | 缓存数据 |
| 向量索引 | 统一分段、Embedding、SQLite、sqlite-vec | 检索单元及相似度 |
| Embedding | 向量模型 | 向量 |
| 统一重排 | 检索单元、可选 Embedding | 排序后的检索单元 |

所有基础设施由网关进程统一装配和管理，通过协议向调用方提供能力。插件内部如何组合这些能力，由插件自行决定。
