# 网关协议

本文描述统一对象与搜索协议及当前落地边界。以下字段表采用协议层示意命名（snake_case）；现行运行期 TypeScript 契约使用 camelCase（如 `sourceId`、`requestId`），V2 manifest 以 `asg-extension.json` 为准，详见 [Extension V2 接口契约](extension-v2-contract.md)。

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
| `services` | `string[]` | 否 | 建议项，声明需要使用的基础设施能力（规划；当前未实现对应公共 `ctx.*` 服务） |

> 现行 V2 实际 manifest 为 `asg-extension.json`（`api_version: 2`）：`plugin_id` 对应 `manifest.id`，搜索源声明用 `search_engines`（仅展示，运行时以入口 `engine` 为准），对象声明用 `objects`，`provides` 仅允许 `search` / `fetch` 且可为空数组；`sources` / `services` 是协议层示意，不是当前 V2 manifest 字段。详见 [Extension V2 接口契约](extension-v2-contract.md)。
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
  "services": [
    "http",
    "cache",
    "index"
  ]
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

搜索候选中还会额外校验引用地址：`web@` 后必须是合法 http/https URL；`file@` 后必须是 64 位小写十六进制 SHA256。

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
- 失败：`ok: false`，含原始 `ref`、稳定 `code` 与 `text`。网关错误码包括：无效引用或地址 `OBJECT_INVALID_REF`（空段或第三方插件 `address` 含 NUL）、调用方取消 `OBJECT_ABORTED`、未找到 `OBJECT_NOT_FOUND`、版本不匹配 `OBJECT_VERSION_MISMATCH`、插件返回形状非法 `OBJECT_INVALID_RESULT`、插件抛错且未提供错误码 `OBJECT_RESOLVE_FAILED`；`web@` 通用抓取失败沿用对应的 `FETCH_*` 错误码。失败直接返回，不回退、不转交 URL 抓取或其它插件。
- `web@` 走通用 URL 抓取（不经过 URL 抓取插件接管，不提供版本）；`file@` 只读取文件存储，返回脱敏元数据与 `version`（文件 id）。
- 第三方对象插件：manifest `objects` 非空时入口需导出 `resolve(address, { version?, signal }, ctx)`（`provides` 可为空数组），返回 `{ type, data, version? }`；`ctx` 只含插件自身的 `pluginConfig` / `pluginSecrets` / `pluginBackends`，不提供宿主配置、密钥或 `logger`。`type` 必须在 `manifest.objects` 中声明，`data` 必须存在，`version` 若提供须非空且与请求版本一致。`resolve` 抛错即失败：异常对象带非空字符串 `code` 时，网关去除首尾空白后作为失败 `code` 透传（建议使用 `OBJECT_*` 形式的大写稳定标识，如 `OBJECT_DENIED` / `OBJECT_DISABLED`）；否则为 `OBJECT_RESOLVE_FAILED`。仅调用方 `signal` 中止才映射为 `OBJECT_ABORTED`；插件自身抛出的超时或中止错误不会伪装成调用方取消。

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

`range` 和 `ranges` 互斥。公共候选只有上述七个字段；展示信息不属于候选，不能混入候选对象。示例中的
`example@` 前缀为插件 `manifest.id` 的示意。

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
- `source_id`、源内排名、融合分、重排分、执行状态由网关补充；各来源上报的原始名次与 `score` 保留在对应来源记录中，不被覆盖。
- 单源不做跨源名次归一化，原始分数与名次保留；`rerank.enabled` 时仍可按 `(融合分 ?? 原始分) × engine_boost` 排序。`score` 缺失不按 0 比较：无分候选不参与数值重排并保持原位，有分候选之间稳定排序；多源按名次写入融合分与重排分。

---

整个搜索协议的核心就是：

```text
输入：query + categories + recallLimit
输出：ref + text + 可选定位信息
```

搜索源内部使用商业 API、网页抓取、App 接口、私有后端还是本地向量索引，均由搜索源自行决定。

## 7. 基础设施协议（规划）

> 当前版本尚未向插件注入下表的公共 `ctx.http` / `ctx.fetch` / `ctx.browser` / `ctx.cache` / `ctx.index`
> 及通用 `ctx.files.download/put` 等服务；已提供的是 V2 私有 `pluginConfig` / `pluginSecrets` /
> `pluginBackends` 与搜索反图请求内的只读 `ctx.files.get/openReadStream`。下表中的公共基础设施契约为
> 后续规划，不代表已经实现的 API；私有后端部分已按 V2 提供。

基础设施规划由网关提供，插件通过声明的 `services` 按需调用，也可以使用自己的客户端及 V2 私有后端。

| 服务标识 | 调用入口 | 能力 |
|---|---|---|
| `http` | `ctx.http` | 基础 HTTP 请求 |
| `fetch` | `ctx.fetch` | 通用抓取、正文提取 |
| `browser` | `ctx.browser` | 浏览器渲染 |
| `files` | `ctx.files` | 文件下载、存储、读取 |
| `cache` | `ctx.cache` | 持久缓存 |
| `index` | `ctx.index` | 向量索引 |

以下为建议的调用契约。

### 7.1 HTTP

```ts
ctx.http.request(url, options)
```

| 字段 | 类型 | 必填 | 含义 |
|---|---|---|---|
| `url` | string | 是 | 请求地址 |
| `method` | string | 否 | 请求方法，默认 GET |
| `headers` | HeadersInit | 否 | 请求头 |
| `body` | BodyInit | 否 | 请求内容 |
| `timeoutMs` | integer | 否 | 请求超时 |
| `signal` | AbortSignal | 否 | 取消信号 |

返回标准 `Response`，由插件自行解析。

### 7.2 抓取与浏览器

复用现有抓取和浏览器实现。

| 接口 | 输入 | 返回 |
|---|---|---|
| `ctx.fetch.page` | `url, options?` | 提取后的正文 |
| `ctx.fetch.extract` | `html, baseUrl?` | 提取后的正文 |
| `ctx.browser.render` | `url, options?` | 渲染后的 HTML |

底层调用不再次进入插件分发。

### 7.3 文件管理

```ts
ctx.files.download(url, options?)
ctx.files.put(bytes, metadata)
ctx.files.get(ref)
ctx.files.openReadStream(ref)
```

文件记录：

| 字段 | 类型 | 含义 |
|---|---|---|
| `ref` | string | 文件对象引用 |
| `name` | string | 文件名称 |
| `contentType` | string | MIME 类型 |
| `size` | integer | 文件字节数 |
| `url` | string | 下载地址 |

反图插件收到 `file@abc123` 后，自行调用文件服务读取。

### 7.4 持久缓存

```ts
ctx.cache.get(key)
ctx.cache.set(key, value, ttlMs)
ctx.cache.delete(key)
ctx.cache.remember(key, ttlMs, loader)
```

| 字段 | 类型 | 含义 |
|---|---|---|
| `key` | string | 插件私有缓存键 |
| `value` | JSON | 可序列化数据 |
| `ttlMs` | integer | 有效期，毫秒 |
| `loader` | function | 缓存未命中时执行的加载函数 |

- 未命中返回 `undefined`。
- 同键并发加载只执行一次，等待者独立取消。
- 按插件及账户隔离，支持跨会话和重启复用。
- 缓存内容和失效时机由插件决定。

### 7.5 向量索引

```ts
ctx.index.put(candidate)
ctx.index.search(query, limit)
ctx.index.delete(identity)
```

**写入字段**复用 `SearchCandidate`：

| 字段 | 类型 | 必填 | 含义 |
|---|---|---|---|
| `ref` | string | 是 | 对象引用 |
| `text` | string | 是 | 索引正文 |
| `ranges` | Range[] | 否 | 分段范围 |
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

- 删除使用 `key`，未提供时使用完整 `ref`。
- 索引命中保留原始范围，不重复分段。
- 插件自行决定是否将命中交给网关重排。
- Embedding 由网关内部统一管理，索引和重排共用计算能力。

### 7.6 插件私有后端

完整沿用 V2：

```ts
setup(ctx)

ctx.pluginBackends.ids
ctx.pluginBackends.dir(id)
ctx.pluginBackends.state(id)
```

插件可以通过现有安装机制交付专用客户端、SDK、独立程序及私有服务，并与上述公共基础设施混合使用。

## 8. 基础设施数据流转图（规划）

以下为后续规划架构，不代表当前版本已实现。当前版本不提供公共 HTTP/缓存/索引/向量服务，插件搜索只返回当次候选，不自动写回历史语料。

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
    Fetch -->|二进制文件| File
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

复用现有 `src/search/embedding/store.ts`，将原来以 URL 为主键的语料库改造成对象分段索引。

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
| `id` | 分段内部标识，关联向量 |
| `scope` | 插件及账户作用域 |
| `identity` | `key` 或完整 `ref` |
| `ref` | 对象引用 |
| `version` | 对象版本 |
| `start_line` | 起始行 |
| `end_line` | 结束行 |
| `text` | 原始分段正文 |
| `content_hash` | 内容指纹 |

sqlite-vec 保存分段 ID 和向量，按作用域及模型兼容性隔离检索。

- 写入：内容指纹去重，批量生成向量，事务替换旧分段。
- 查询：查询文本向量化，执行 KNN，关联 SQLite 取回原始分段。
- 删除：同时删除正文记录和向量，通过写入代次阻止迟到任务恢复数据。
- 重建：直接使用保存的正文重新生成向量。

### 8.2 缓存怎么实现

SQLite 持久化数据，进程级 `Map` 合并正在执行的同键加载任务。

```mermaid
flowchart LR
    A["cache.remember"] --> B{"SQLite 有效缓存"}
    B -->|命中| R["返回数据"]
    B -->|未命中| C{"同键任务存在"}
    C -->|是| D["等待已有任务"]
    C -->|否| E["执行 loader"]
    E -->|成功| F["写入 SQLite"]
    F --> R
    D --> R
```

缓存表：

| 字段 | 含义 |
|---|---|
| `scope` | 插件及账户作用域 |
| `key` | 插件私有键 |
| `value` | 序列化数据 |
| `expires_at` | 过期时间 |
| `size_bytes` | 数据大小 |
| `last_access_at` | 最近访问时间 |

- 联合主键：`scope + key`。
- 同键共享任务，等待者独立取消。
- 按 TTL 和容量清理。
- 缓存和向量索引独立管理。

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
- 文件元数据记录类型、大小、来源等信息。
- 文件引用关联访问范围和实际文件。
- 支持流式读取。
- 复用现有 TTL 和容量清理机制。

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
