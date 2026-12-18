# 网关协议

本文描述统一对象与搜索协议及当前落地边界。以下字段表采用协议层示意命名（snake_case）；现行运行期 TypeScript 契约使用 camelCase（如 `sourceId`、`requestId`），V2 manifest 以 `asg-extension.json` 为准，详见 [Extension V2 接口契约](extension-v2-contract.md)。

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
| `services` | `string[]` | 否 | 按需声明 `http`、`fetch`、`browser`、`files`、`cache`、`index` |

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

## 2. 搜索能力 SourceCapability

| 字段 | 类型 | 必填 | 含义 |
|---|---|---|---|
| `category` | string | 是 | 搜索类别 |
| `own` | boolean | 否 | 是否为自有类别 |
| `requires_query` | boolean | 否 | 是否需要查询内容 |
| `multi_category` | boolean | 否 | 是否支持多类别联合搜索 |
| `recall` | RecallCapability | 否 | 召回能力 |
| `description` | string | 否 | 查询语法及使用场景 |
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

内部读取入口是抓取服务的 `resolve(ref, { version?, signal? })`；遵守现行 MCP 契约，不新增 Agent 工具或参数，当前也不通过 MCP `fetch` 工具接收 `ref`。结果沿用 `FetchOutcome` 外层，成功带对象字段、失败带错误码：

```ts
interface FetchResolveOutcome {
  ok: boolean;
  ref: string;
  code?: string;
  text: string;
  type?: string;
  data?: unknown;
  version?: string;
}
```

- 成功：`ok: true`，含原始 `ref`、`type`、`data`、可选 `version` 与文本 `text`。
- 失败：`ok: false`，含原始 `ref`、稳定 `code` 与 `text`。无效引用、未找到、版本不匹配、插件返回结构非法分别为 `OBJECT_INVALID_REF`、`OBJECT_NOT_FOUND`、`OBJECT_VERSION_MISMATCH`、`OBJECT_INVALID_RESULT`。`web@` 通用抓取失败沿用 `FETCH_*`。
- `fetch.timeout_ms` 是整次抓取或读取的总期限（默认 15000 ms），DNS、重定向、浏览器回退、正文处理与落盘共享预算。对象读取超时返回 `OBJECT_TIMEOUT`，其中 `web@` 沿用 `FETCH_TIMEOUT`。只有调用方取消才映射为 `OBJECT_ABORTED`。
- `web@` 走通用 URL 抓取（不经过 URL 抓取插件接管，不提供版本）；`file@` 只读取文件存储，返回脱敏元数据与 `version`（文件 id）。
- 第三方插件声明非空 `objects` 时须导出 `resolve(address, { version?, signal }, ctx)`，`provides` 可为空数组。上下文只包含自身的 `pluginConfig` / `pluginSecrets` / `pluginBackends` 和第 7 节中已授权且可用的服务，不提供宿主配置、密钥或 `logger`。
- 插件返回 `{ type, data, version? }`。`type` 必须在 `manifest.objects` 中声明，`data` 必须存在。提供的 `version` 须非空，调用方指定了版本时必须精确匹配。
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
- 以 `(key ?? ref, version, range)` 区分命中。跨源合并保留各自的原始引用；同一对象的不同版本、不同分段分别交付。`num_results` 只限制最终交付的单元数，不改变单源召回目标。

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

---

整个搜索协议的核心就是：

```text
输入：query + categories + recallLimit
输出：ref + text + 可选定位信息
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

`page` 直接调用通用抓取，跳过插件选择；`render` 可选 `auto`（默认）、`never`、`always`。插件页面渲染使用本地浏览器，不与其他调用共享页面、Cookie 或站点存储。需要下载二进制文件时显式使用 `files.download`。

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

网关下载地址沿用 `/files/<id>` 路由，持有该链接即可下载。该路由不识别插件账户，可用 `fetch.files_route: false` 关闭；关闭后通用抓取与插件返回的二进制产物仍落盘并给出 `file@` 引用，内联 `data:` 图片不落盘。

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

网关只排序当次返回的候选，不自动缓存或回放最终结果，不自动写入或召回历史索引。正式服务和 bench 共用运行期装配；插件服务不增加 MCP 工具或参数。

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
