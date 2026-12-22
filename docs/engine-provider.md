# 引擎 Provider 与搜索源配置

本文说明搜索源实例配置、`EngineProvider` 协议、搜索源接入与观测边界。结果、用量和错误语义见 [网关协议](gateway-protocol.md)；逐源配额、分发模式、状态持久化与原生抓取见[使用指南](usage.md)（历史文档[无状态搜索网关需求](stateless-search-requirements.md)已注明被替代）。

## 1. 搜索源形态

| 形态 | 注册/配置入口 | 执行者 |
| --- | --- | --- |
| SearXNG 实例 | `search.sources.<id>`，`type: searxng` | 该实例的 SearXNG 适配器 |
| MCP 源 | `search.sources.<id>`，`type: mcp`（Streamable HTTP / stdio） | 该工具适配器 |
| V2 扩展搜索源 | `data/extensions/<id>/asg-extension.json` 与入口 `engine` | 插件 `runtime.search` |
| 仓库内置 provider | `src/engines/registry.ts`；当前仓库仍注册的内置源 | gateway（Node） |

- 正式支持：`search.sources.<id>` 的 `type: searxng` 与 `type: mcp`（Streamable HTTP / stdio）、V2 `gateway.search` / `gateway.reverse_image` 扩展源，以及当前仓库仍注册的内置 provider。新增能用现有协议表达的供应商只需配置 `search.sources.<id>`（字段、MCP 字段映射、凭据与限制见 [网关协议](gateway-protocol.md) 1.1），不修改核心；复杂转换、非 MCP 本地 CLI/HTTP、对象引用、分段或展示映射通过 V2 私有后端/插件接入。
- 每个配置键生成独立源实例；MCP 每次搜索新建独立 Client + Transport 并在结束/失败/取消时关闭，只调用指定 `tool`；SearXNG 多实例按 ID 隔离，具名引擎写 `<实例ID>:<引擎名>`。`search.sources` 默认 `{}`；未配置 SearXNG 时启动、健康检查、搜索和 bench 均不探测它，仅配置其他源即可运行；不按同名引擎隐式回退。
- 通用 MCP 映射的真实边界：只写 `input.query` / 可选 `input.limit`，只读 `structuredContent`（不解析自由文本 `content`），仅映射公开 http/https `ref`、文本、可选有限 `score` 与可选 `billing` 路径；不表达 `key` / `version` / `range` / `display` / 对象引用或任意额外工具参数。HTTP 3xx 不跟随、不自动重试，HTTP/stdio 响应上限 4 MiB，默认 `timeout_ms` 15000。
- `search.routing` 只保存源 ID 路由策略（默认角色、类别角色、顺序、排除、扇出、`distribution`），不保存实例、凭据或搜索结果。逐源配额用量、轮换游标及明确耗尽/限流等待由网关 `SourceState` 单独管理（默认持久化于 `<root>/data/source-state.sqlite`，`source_state.persistent: false` 时用宿主内存），见[使用指南](usage.md)。旧顶层 `searxng` 与 `search.routing.searxng_role` 已移除，启动即报错并指出字段。
- 当前仓库仍保留若干内置 provider 与旧商业源配置段；它们作为独立正式适配器保留，不因通用 MCP 接入而回退或替换，新增接入不应再以新增内置 provider 或供应商专属配置段为路径。

CLI 与运行期共享 `src/engines/types.ts` 里的 `EngineKind` / `EngineGroup` / `EngineRecord`；`src/cli/engines/types.ts` 只是重新导出这些公共类型，并保留 CLI 专属的 `EngineStore` 契约。

## 2. EngineProvider 协议

定义在 `src/engines/provider.ts`：

```ts
interface EngineProvider {
  id: string;              // `${group}:${name}`
  pluginId?: string;       // 外部 search 插件对应的 manifest id；内置 provider 不设置
  group: EngineGroup;
  name: string;
  kind: EngineKind;
  displayName: string;     // 面向用户/错误文案与本地能力目录
  description?: string;    // 源能力说明（本地能力目录元数据，不含凭据）
  capabilities(ctx: EngineProviderContext): readonly SourceCapability[]; // 必填；类别/召回声明
  requires?: readonly string[];    // secrets.… / secret:<name> / config:…（外部扩展的 requiresV2 归一化结果）
  available(ctx): boolean; // 前置条件（密钥 / 上游能力开关）
  enabled?(ctx): boolean;  // 引擎自身的启用状态
  enabledPath?: readonly string[]; // gateway.search / gateway.upstream 写回 gateway.yaml 的布尔路径（外部扩展的 enabledPathV2 归一化结果）
  runtime?: EngineRuntime;
  /** 可选预检：返回当次已验证范围的 runtime、跳过原因、本地非法或提示。 */
  prepareSearch?(options: SourceSearchOptions, ctx: EngineProviderContext): Promise<SearchPreparation>;
  account?: string;        // 源级并发/共享预算等分组标识；配额、游标与临时等待由网关 SourceState 管理
  aliases?: readonly string[]; // 同一搜索源的别名（本地目录检索与源解析）
  timeoutMs?(ctx): number | undefined; // 源默认超时，服务层再与请求剩余预算取最小
  authHint?: string;
}

interface SourceCapability {
  category: string;
  own?: boolean;          // 自有类别；false/缺省认领原生类别
  requiresQuery?: boolean;// 热榜等自有类别可为 false
  multiCategory?: boolean;// 是否能一次调用满足多个类别
  description?: string;   // 查询语法及使用场景
  aliases?: readonly string[]; // 能力别名；仅用于本地能力目录发现，不参与类别路由
  examples?: readonly string[]; // 查询示例
  recall?: { mode: "count"; defaultLimit?: number; maxLimit?: number; adjustable?: boolean }
         | { mode: "page" | "source" };
  // 没有 options 字段；内部字段统一 camelCase
}

interface SourceSearchOptions {
  categories: readonly string[]; // 本次请求类别（只读）
  recallLimit?: number;          // 按当前源能力解析的召回目标；自主召回时省略
  signal: AbortSignal;           // 请求取消信号
  language?: string;             // 请求语言，源适配器按自身协议解释
  safesearch?: string;           // 请求安全等级，源适配器按自身协议解释
}

interface EngineRuntime {
  kind: "search" | "upstream" | "reverse_image";
  search(
    query: string,
    options: SourceSearchOptions,
    ctx: EngineProviderContext,
  ): Promise<GatewaySearchResult>;
}

interface SearchPreparation {
  runtime?: EngineRuntime;
  skipReason?: string;
  invalid?: string;
  note?: string;
}
```

外部扩展入口只声明 V2 元数据字段 `requiresV2` / `enabledPathV2`；loader 加载时把它们归一化为内部
`EngineProvider.requires` / `enabledPath`。CLI、能力目录与运行期只消费归一化后的内部字段。
loader 对 `provides: ["search"]` 的入口只接受 `gateway.search` / `gateway.reverse_image` 两组、
`runtime.kind` 为 `search` / `reverse_image`，固定 `kind: "gateway"` 与 `pluginId: manifest.id`，
只保留 `EngineProvider` 接口中的字段，未知字段不会透传。

`EngineProviderContext` 是 provider 唯一的输入：

```ts
{
  config: Record<string, unknown>;   // 与 gateway.yaml 同形的切片（内置实现使用）
  secrets: Record<string, unknown>;  // 与 secrets.yaml 同形的切片（内置实现使用）
  pluginConfig?: Readonly<Record<string, unknown>>; // 第三方 search 插件私有配置
  pluginSecrets?: Record<string, string>; // 第三方 search 插件密钥（已解析）
  pluginBackends?: PluginBackends;   // V2 声明 backends 时注入
  // 以下 3.6–3.8 服务仅声明且可用时于 runtime.search 实际调用注入：
  cache?: PluginCache;
  index?: PluginIndex;
  http?: PluginHttp;
  fetch?: PluginFetch;
  browser?: PluginBrowser;
  files?: PluginFileReader & Partial<PluginFiles>; // 反图 file@/image_path 输入提供只读视图；声明 files 时含完整服务
  logger?: Logger;                   // 脱敏转发：只暴露日志方法并擦除本插件私有密钥，不是宿主原对象
}
```

- CLI 向内置 provider 传原始 `configPlain`（整份 gateway.yaml）与 secrets；运行期内置源只接收搜索配置、
  当次请求参数和 `secrets.search`。
- loader 对所有外部搜索插件统一隔离宿主上下文：`ctx.config` 与 `ctx.secrets` 恒为 `{}`，不会看到宿主
  配置或密钥；按条件注入自身的 `pluginConfig`（有 `config_schema` 或非空配置）、`pluginSecrets`（解析后
  非空）与 `pluginBackends`（manifest 声明 `backends`），并按 manifest `services` 与可用性在 `runtime.search`
  实际调用注入服务句柄，并注入脱敏转发后的 `ctx.logger`（可选；仅暴露日志转发方法并擦除本插件私有密钥，不能关闭或篡改宿主 logger）。元数据钩子与 `setup` 不注入任何服务。
- 服务句柄仅在 `runtime.search` 实际调用且 manifest 声明对应 `services`、可用性满足时注入，未满足时字段缺省；
  `cache` / `index` / `http` / `fetch` / `browser` / `files` / `mcp` 互相独立（`plugin_cache` 关闭不影响网络/文件服务；
  `ctx.index` 需 `plugin_index.enabled=true`、embedding 启动探针成功与 `sqlite-vec`；`ctx.browser` 需 `browser.enabled`
  开启且已装配浏览器池，启用后的启动/渲染失败属调用错误，不会使字段缺省）。
  句柄仅当次调用有效，不得跨调用保存；在 `cache.remember` 共享 loader 内各服务默认跟随共享任务生命周期，
  普通调用受请求生命周期与关闭约束。完整 API、可用性、作用域、索引命中（可直接作候选，按需把 `similarity` 转为 `score`）
  与取消语义见 [Extension V2 接口契约](extension-v2-contract.md) 3.6–3.8；插件须显式调用，未使用不建库，网关分页不使用插件缓存或索引。
- provider 内部一律用 `asObject` / `dig` 读取，不依赖完整 schema 类型，因此两种调用方可以共用。
- 外部 search 插件读取 `ctx.pluginConfig`：来源是 `gateway.yaml` 的
  `extensions.<manifest id>.config`，已按 manifest 的 `config_schema` 校验并补齐默认值，递归冻结。
- 外部 search 插件读取 `ctx.pluginSecrets`：来源是 `secrets.yaml` 的
  `extensions.<manifest id>.<name>`，`env:NAME` 已解析，空值过滤后非空时才注入；密钥只认 manifest id，
  不读取 `extensions.<engineId>.<name>`。
- `gateway.reverse_image` 的 `runtime.search` 仅在输入为 `file@...` 或 `image_path`（网关转为 `file@...`）时获得
  当次请求的只读 `ctx.files` 视图：`get(ref)` 同步取得 `{ ref, name, contentType, size }`，需要字节内容时用
  `openReadStream(ref)` 读流；仅授权本次查询引用，不提供 `put` / `download`，调用结束后失效且不随共享缓存 loader 延长。
  输入为图片 URL 时不建立额外文件授权（未声明 `"files"` 时 `ctx.files` 缺省）；声明 `"files"` 时始终获得完整
  `PluginFiles`，并优先叠加当次精确授权引用，其余只读自身持久作用域。普通 `runtime.search` 只有在声明 `"files"` 时才获得 `ctx.files`。

`requires` 支持以下依赖：

- `secrets.a.b`：内置密钥，读 `secrets.yaml` 的 `a.b`；
- `secret:<name>`：扩展密钥，读 `secrets.yaml` 的
  `extensions.<manifest id>.<name>`；值为空（含解析后的 `env:` 为空）时
  `available()` 强制返回 false。`asg engines enable` 的依赖检查只认这一个键。
- `config:a.b`：配置依赖，读 `gateway.yaml`。

此外，`SearxngStore` 会为 `settings.yml` 中带 `api_key` 的引擎产出
`searxng.engines.<name>.api_key`（`about.require_api_key: false` 可显式关闭），
由 `asg engines enable` 按 `MISSING_SECRET` 处理；网关 provider 一般不需要声明它。

扩展入口用 `requiresV2` 声明依赖（路径以 `extensions.<manifest id>.*` 为准），用
`enabledPathV2` 声明开关路径；两者在加载时归一化为内部 `requires` / `enabledPath`。CLI 的
`asg engines enable` 使用同一归一化结果。

运行期统一使用 `EngineRuntime`（没有 `routing()` 或 `runtime.plan()`）：

- `kind` 仍为 `search` / `upstream` / `reverse_image`，但三者共用
  `search(query, options, ctx)`，成功都返回 `GatewaySearchResult`。
- 文本与通用上游的 `query` 是查询字符串；反图源的 `query` 是图片 URL 或 `file@...` 引用；
  仅 `file@...`（或 `image_path` 转 `file@...`）输入会提供只读 `ctx.files` 视图，插件通过
  `ctx.files.get(ref)` 同步读取元数据、`ctx.files.openReadStream(ref)` 读取文件流。
- `options` 包含 `categories`、可选 `recallLimit` / `language` / `safesearch` 与必填的 `signal`；没有 `limit` / `hot` / `timeoutMs`。源级超时由 provider 自身配置决定，协作取消使用 `signal`。
- 所有搜索源（含 SearXNG、MCP、第三方插件、通用上游）成功都返回 `GatewaySearchResult`：
  `results` 为 `SearchCandidate[]`，可另带可选 `display?: SearchDisplay`；失败返回 `GatewaySearchError`。
- 成功与失败均可带可选 `billing`，字段为 `upstreamCalls?` / `usage?[] { unit, amount }` / `cost? { currency, amount, estimated }`。缺项不等于零；非法用量只丢该项并记录诊断，不丢弃合法候选（完整规则见 [网关协议](gateway-protocol.md) 6.1）。旧计费字段不解释为已知用量，当次观测汇总不跨请求累计；源配额用量由网关按显式策略单独记录（见[使用指南](usage.md)）。
- 错误由适配器提取事实（类别证据、可用状态码、脱敏上游码、重试提示、网络阶段等），网关统一归一化并分类公开码（完整类别表见 [网关协议](gateway-protocol.md) 6.2）。源不得用 `invalid_request` 冒充调用者参数错误；非法候选与畸形响应归 `invalid_response`，归公开码 `SEARCH_UPSTREAM`。网关按逐源配额和官方默认策略记录用量；仅明确额度耗尽或带明确等待的限流会临时跳过该源（受 `retry_interval`/上游 `retryAfter` 约束），不做健康评分或永久封禁，其他失败只影响本次请求。
- 公共候选 `SearchCandidate` 只有七个字段：`ref` / `text` / 可选 `key` / `version` / `score`，以及互斥的 `range` / `ranges`；`ref` 按首个 `@` 寻址，`web@` 须为合法 http/https URL、`file@` 须为 64 位小写十六进制 SHA256、其他前缀须是已加载的对象插件且私有地址不能含 NUL。
- `display.items` 按 `results` 原始下标对齐（与 `ref` 无关），可含 `title` / `content` / `engines` / `publishedDate` / `imgSrc` / `thumbnailSrc` / `resolution` / `imgFormat` / `imgSource`；返回级还可带 `answers` / `corrections` / `suggestions` / `infoboxes`。
- 成功结果只按 `SearchCandidate` 读取，不双读旧网页数据项（`url` / `title` / `content` / `engine`）；展示信息只能放 `display`，不得混入候选，缺失不伪造。
- `display` 只用于渲染与展示，不参与候选身份、去重、排序或 `engine_boost`。

### 2.1 召回与最终返回（0.6.0）

`limit`（MCP 每页条数）只控制最终选择。调度器按源、按类别解析 `recall_limit`，将目标放入 `options.recallLimit`。插件可以在 `config_schema` 定义私有配置，例如整数 `page_size`，由 `capabilities(ctx)` 读取已校验的 `ctx.pluginConfig`：

```ts
capabilities(ctx) {
  const size = ctx.pluginConfig?.page_size;
  return [
    { category: "images", recall: { mode: "count", defaultLimit: typeof size === "number" ? size : 20, maxLimit: 50 } },
    { category: "example_hot", own: true, requiresQuery: false, recall: { mode: "source" } },
  ];
}
```

- `count`（含未声明）：显式召回目标优先，其次为源默认值，最后为 `search.recall_limit`（默认 10）。`maxLimit` 限制目标，`adjustable: false` 忽略请求覆盖。
- `page`：只传显式目标。SearXNG 按原请求取一页，有目标时只保留该页前若干候选，不添加远端条数参数或自动翻页。
- `source`：不传 `recallLimit`，由源决定获取整榜、单页等。网关仍限制最终输出。

所有搜索源（文本、搜图、反图、通用上游）统一收到 `search(query, options, ctx)`；`options` 包含
`categories: readonly string[]`、可选 `recallLimit?: number` / `language?: string` / `safesearch?: string` 与必填 `signal: AbortSignal`，不含
`limit` / `hot` / `timeoutMs`。自主或分页源应使用 `options.recallLimit` 判断是否有显式目标，缺省时由源自行决定；
`options.signal` 可用于协作取消，插件自有超时由插件配置决定。反图与文本源共用这些可选字段，反图 `query`
仍是图片 URL 或 `file@...` 字符串；仅文件输入（含 `image_path` 转 `file@...`）通过只读 `ctx.files.get(ref)` /
`ctx.files.openReadStream(ref)` 读取，URL 输入不获额外文件授权。

## 3. 搜索源接入

能用现有协议表达的供应商通过 `search.sources.<id>` 配置（SearXNG 与 MCP HTTP/stdio 字段映射见 [网关协议](gateway-protocol.md) 1.1），只需配置，不新增 provider、不改核心。复杂转换、非 MCP 本地 CLI/HTTP 通过 V2 私有后端/插件接入。不保留供应商专属配置入口、固定单例或隐式引擎名回退。仓库内置 provider 仍由 `src/engines/registry.ts` 编译期注册，id 重复在模块加载时抛错；它们不是新增供应商的推荐入口。

### 3.1 第三方扩展的路由、私有配置与密钥

`src/extensions/loader.ts` 加载 `provides: ["search"]` 的扩展时，`extensions` 段里有两类键：

```yaml
extensions:
  weibo:                      # manifest id：私有配置（config）
    config:
      enabled: true
      limit: 20
  "gateway.search:weibo":     # engineId：路由覆盖（routing）
    routing:
      category: news
      hot_category: news_hot
```

- `routing` 按 **engineId** 读取，只对 `group: "gateway.search"` 的文本源类别覆盖生效；
  类别覆盖绑定插件 `capabilities(ctx)` 中对应角色的声明，不会凭空生成能力；图搜源不参与覆盖。
  逐源配额同样按 **engineId** 写在 `extensions.<engineId>.quota`（与 `routing` 同惯例，字段见[使用指南](usage.md)）。
- `config` 按 **manifest id** 读取，交给 manifest 的 `config_schema` 校验并补默认值，
  再以 `ctx.pluginConfig` 注入插件的 `capabilities()` / `available()` / `enabled()` / `runtime`。
  配置未声明 schema 时原样透传；空对象不注入。
- `secrets` 只认 manifest id：`extensions.<manifest id>.<name>`（见第 2 节 `secret:<name>`）。
- `extensions.<manifest id>.storage_account` 不进入 `pluginConfig`、不属于 `config_schema`、不等于
  `engine.account`，是缓存、向量索引与文件授权/元数据共用的宿主可选持久作用域别名（规则见契约 3.6）。
- `ctx.files` 私有读写仅限自身插件 + 账户作用域；`fetch.files_route` 开启时返回的 `url` 是公开 `/files/<sha256>`
  链接（不按账号鉴权，持有 URL 即可访问），关闭该路由时没有 `url`。

有 `routing.category` / `routing.hot_category` 时，loader 包装 provider 的类别/能力声明：
按普通/热榜角色从 `capabilities(ctx)` 选择声明（同角色只有一个时绑定它，多个时按类别名唯一命中），
把类别名改为覆盖值并保留原声明的召回等字段；不生成 `routing()` 或 `runtime.plan()`，也不会在缺少
对应角色声明时补造能力。类别匹配大小写不敏感。调用 `runtime.search` 时，loader 再把网关侧覆盖类别
反向映射回插件声明的类别，插件实际收到的是自身声明的类别名，目录与展示仍使用覆盖值；有覆盖时
若声明失效或请求类别无法唯一映射，直接返回 `ok: false`、`error.kind: "invalid"` 的结果且不调用
插件运行时。原始 `query`、`options.recallLimit` 与 `options.signal` 保持不变，
且不修改调用方传入的 `options` 数组。

扩展引擎入口用 `enabledPathV2` / `requiresV2` 指向自己的私有配置，loader 加载时归一化为内部
`enabledPath` / `requires`，让 `asg engines enable/disable` 直接写回 `gateway.yaml`（`GatewayStore`
只按路径写布尔值，不关心它属于哪个段）：

```ts
enabledPathV2: ["extensions", "example", "config", "enabled"],
enabled: (ctx) => ctx.pluginConfig?.enabled !== false,
```

对应 `config_schema` 里声明 `enabled: { "type": "boolean", "default": true }`，
用户也可以直接用 `asg extensions config example --set enabled=false` 修改同一个开关。
`requiresV2` 只声明额外前置依赖（如 `secret:<name>` 或独立开关），不要把 `enabledPathV2`
指向的开关本身列为必需依赖，否则关闭后 `asg engines enable` 会因依赖不满足无法重新启用。

官方微博插件（0.2.2）的等价写法：搜索源开关是 `search.enabled`，但依赖插件总开关
`config.enabled`：

```ts
enabledPathV2: ["extensions", "weibo", "config", "search", "enabled"],
requiresV2: ["config:extensions.weibo.config.enabled"],
```

外部插件只声明 `enabledPathV2` / `requiresV2`；`enabledPath` / `requires` 是 loader 归一化后的内部字段。
`requiresV2: ["secret:<name>"]` 会在加载时按 manifest id 解析密钥依赖。

`--clear` 会删除 `extensions.<engineId>.routing`，插件恢复自身 `capabilities(ctx)` 声明。

### 3.2 通用上游（`gateway.upstream`）

当前内置 `gateway.upstream:deepseek` 通过 `capabilities(ctx)` 认领 `general`（`account: "deepseek"`），
与其它网关原生源一样进入 `buildSourceCatalog`，按类别角色策略调度并直接请求上游；不硬编码“仅 general
与 SearXNG 并发”。未配置类别策略时按统一路由模型参与；要在某类别与 SearXNG 并发，需在类别策略中将两者
列入常驻等角色。

通用上游与其它源共用 `EngineRuntime` 和 `SourceSearchOptions`，没有独立的 `options` 扩展；同样使用
`categories`、可选 `recallLimit` / `language` / `safesearch` 与必填 `signal`，不携带 `limit` / `hot` / `timeoutMs`。

是否调用由统一路由与调度器决定：

1. `enabled(ctx) === true`；
2. `available(ctx) === true`（密钥解析后非空）；
3. `capabilities(ctx)` 覆盖本次请求类别（DeepSeek 只声明 `general`）；
4. `query.trim() !== ""`（无需关键词类别按统一规则例外）；
5. 类别角色策略或显式源选择允许本次调用。

provider 的 `available()` 必须先用 `resolveSecretValue` 解析 `env:` 再判空（CLI 传入的
可能是 `env:DEEPSEEK_API_KEY` 原文）；`enabled()` 严格要求
`search.deepseek.enabled === true`，缺省为 false。

`options` 不携带 `minScore` 或源内私有参数，需要的参数由 provider 自身配置决定。
空结果返回 `ok: true, results: []`；调用失败返回 `ok: false`，由服务层按当次策略降级并追加说明；失败不记入后续请求。

融合规则：

- 至少两个源有清洗后的有效候选时做**源内名次归一化**（第 1 名 `1.0`，第 2 名 `(n - 1) / n`，
  最后一名 `1 / n`），所有类别（含反向图搜）统一按名次融合，不直接比较不同来源量纲不明的原始分；
  单源不做跨源名次归一化，保留原始分与顺序，`rerank.enabled` 时仍可按 `(融合分 ?? 原始分) × engine_boost` 排序。
- `score` 缺失不等于零：单源或无融合分的候选中，无分项不参与数值比较、保留在原位，有分项之间稳定排序；
  图片多样性在缺失可比值时保留原顺序截取。
- 按候选单元身份 `(key ?? ref, version, range)` 合并；`origins` 合并各来源并保留每个来源上报的
  原始名次与 `score`，不覆盖；展示字段只在 `display` 中按原始下标对应合并，缺项不补造。
- 图片适配器用有效原图直链（缺失时用有效缩略图）生成 `web@image:<规范化图片 URL>` 身份键，`ref` 优先保留来源页。共用来源页的不同图片各自命中；跨源插件如需合并同一图片，应显式提供相同的 `key`。普通网页的配图不改变网页身份。
- 多源 `rerank.enabled=false` 时仅按归一化融合分稳定降序且不应用 `engine_boost`；启用时按
  `(fusionScore ?? score) × engine_boost` 稳定降序。`engine_boost` 只匹配真实已注册源
  （`sourceId` / 已注册源名）或真实 SearXNG 引擎标签，不能由插件自报的展示 `engines` 伪造；
  同分保持计划与源内顺序。
- 最终加权分写入 `rerankScore`，不覆盖来源原始 `score` 或原始名次；不再调用旧的
  `rerankResults` 做二次 boost。
- 部分源失败时保留可用候选、提示并标记不完整；全部失败时按公开码聚合（规则见 [网关协议](gateway-protocol.md) 6.2），不按供应商身份优先取错。
- 新搜索只使用当次召回的结果。网关保存 7 天的分页快照，显式翻页不调用搜索源。
- 通用上游的执行记录并入统一 `SearchMetrics.sourceMetrics`（包含 `called` / `status` / 原始与清洗计数等），没有独立的 `generalUpstreams` 指标。

CLI 支持 `asg engines list/enable/disable/secret`，类别角色通过 `asg categories route` 管理。该组只允许内置 provider。

## 4. CLI 与运行期如何消费

### CLI

`src/cli/engines/stores/gateway.ts`：

- `list` 调用 `buildSourceCatalog({ config, secrets })`，从目录条目生成 reverse_image / search / upstream 记录：
  `id/name/kind/enabled/available/capabilities/routing/requires/account/aliases` 等取目录结果（能力含
  `capabilities(ctx)` 声明、loader 类别覆盖与归一化，以及冲突拒绝/反图 `sources` 启用状态）。
- **写入仍由 store 负责**：reverse_image 增删 `sources` 数组；文本源与通用上游按 provider 的内部
  `enabledPath` 写布尔值（外部插件的 `enabledPathV2` 已由 loader 归一化为 `enabledPath`）。provider 不碰 YAML。

### 运行期

`src/search/service.ts`：

- 内置源与插件由同一注册表进入能力目录、类别计划和调度器。显式指定源时仅执行所选集合；类别配置的 `mode: explicit` 限定允许集合，集合内仍按常驻、轮换及兜底规则执行。
- 显式 `engines` 选择已注册源；SearXNG 具名引擎写作 `<实例ID>:<引擎名>`，由该实例 `/config` 校验。未知、重复、歧义或不支持的显式选择在出站前失败，不转投同名引擎。插件自有类别只能由所属源执行。
- 搜图插件通过 `gateway.search` 声明原生 `images` 能力；反图插件通过 `gateway.reverse_image` 接收图片 URL 或 `file@...` 字符串（仅 `file@...` / `image_path` 输入通过当次只读 `ctx.files.get(ref)` / `ctx.files.openReadStream(ref)` 读取，且仅授权本次查询引用；URL 输入不获额外文件授权；声明 `"files"` 时叠加完整文件服务），在 `search.reverse_image.sources` 中使用注册短名。未配置 SearXNG 实例时不调用 SearXNG；显式策略决定实际参与的源。
- 所有类别共用上述融合规则，空结果源不改变排序。图片与反图跳过文本向量重排；文本聚合支持基于当次候选的语义重排与 MMR。可替换源的对照测试见 `__tests__/source-rerank-{text,image,semantic}.test.ts`。
- 运行期与 bench 正式运行期都装配同一套扩展基础设施服务（按 manifest `services` 与配置可用性注入，规则见 [Extension V2 接口契约](extension-v2-contract.md) 3.6–3.8）；插件须显式调用，网关分页不依赖插件缓存或索引。

### 单源诊断与 bench

`SearchService.single(request)` 对指定源执行正式调度、调用、校验、清洗、排序、图片多样性与数量限制，只省略渲染。请求参数沿用 `SearchParams`，去掉 `engines` / `fanout` / `imagePath`，增加 `sourceId`。

- 返回 `{ ok, code?, metric, finalCount?, semanticStatus?, degraded? }`。`finalCount` 是实际选中交付数，失败或未调用时省略。未到达语义阶段时省略 `semanticStatus` 与 `degraded`。
- 正式搜索与单源诊断对同一失败源使用同一分类端口和公开码：`source-error` 只归一化一次；`authentication` / `permission_denied` → `SEARCH_AUTH_REQUIRED`，`timeout` → `SEARCH_TIMEOUT`，调用者参数/显式选源非法 → `SEARCH_INVALID`，其余标准类别（含 `invalid_response`、`protocol_error`、`rate_limited`、`quota_exhausted`、`network`、`unavailable`、`unknown`）→ `SEARCH_UPSTREAM`。插件响应缺失 `results` / `error` 等外层结构或含非法候选时归 `invalid_response` → `SEARCH_UPSTREAM`，不归咎调用者参数。完整类别见 [网关协议](gateway-protocol.md) 6.2。
- bench 按 `metric.cleanedCount` 统计实时上游命中，按 `finalCount` 统计最终交付，未观测到的语义状态记为 `unknown`。源耗时使用 `metric.callMs`，与端到端耗时分开记录。
- bench 未装配本地文件源；`image_path` 或 `file@` 反图读取需在完整服务运行期验证。

## 5. 注册边界

当前是**编译期静态注册**：

- `registry.ts` 直接 import 内置 provider，构建时全部打包；
- id 重复属于编程错误，模块加载即 throw；
- 内置 provider 没有动态发现；第三方扩展通过 `data/extensions` 加载 search 引擎（见 `docs/extensions.md`），再以 overlay 形式合并进注册表。

`extensions.<engineId>.routing` 只对类别覆盖生效，按 3.1 的规则绑定插件 `capabilities(ctx)` 中对应角色的声明，不改变 provider 的启用状态；启用/禁用
仍由 `asg engines enable/disable` 按 provider 的 `enabledPath`（外部插件的 `enabledPathV2` 已归一化；
内置源写 `search.*`）写入。

当前已知边界：

- 新供应商优先通过 `search.sources.<id>`（SearXNG/MCP）或 V2 插件接入，都不需要改核心 schema。仅仓库现存内置 provider 若带独立配置段，才涉及同步 `settings/schema.ts`；
  第三方扩展使用 manifest 的 `config_schema` + `extensions.<id>.config`。
- 通用上游（`gateway.upstream`）只允许内置 provider：`extensions/loader.ts` 的 search 入口只接受
  `gateway.search` / `gateway.reverse_image`；现存内置源改动才涉及 `settings/schema.ts` 与 `settings/secrets.ts`。
- 内置以图搜图源仍需同步 `GATEWAY_SOURCES` / `GATEWAY_SOURCE_SPECS`（默认 `sources` 与依赖）；`reverse_image.sources` 本身接受插件有效非空短名，新增插件源不需要改核心 schema。

## 6. 能力目录、类别路由与调度（搜索源组件化）

### 6.1 模型分工

| 模型 | 实现位置 | 说明 |
|---|---|---|
| 类别定义（M-01） | `src/search/categories.ts` | 原生类别清单（`general/news/finance/images/science/academic/...`）；自有类别来自源能力声明 |
| 搜索源定义（M-02） | `EngineProvider` + `src/engines/registry.ts` | 沿用现有注册入口，无平行注册体系 |
| 能力声明（M-03） | `EngineProvider.capabilities(ctx)`（必填） | 显式声明类别、输入要求与召回能力；没有 `routing()` / `runtime.plan()` 兼容推导 |
| 生效类别/源索引（C-04） | `src/engines/source-catalog.ts` | 每次请求/CLI 查询现建；冲突声明被拒绝并报告冲突类别与涉及源 |
| 路由策略（M-04） | `gateway.yaml → search.routing` | 只保存源标识/模式/角色/顺序/排除/扇出，不保存实例/凭据/健康/结果；旧 `searxng_role` 拒绝 |
| 运行状态（M-05） | 请求内执行状态 + `src/sources/state.ts` 的 `SourceState` | 请求内负责排队、取消、预算、并发槽与本次终态；跨请求配额用量、轮换游标及明确耗尽/限流等待由 `SourceState` 管理（默认持久化于 `<root>/data/source-state.sqlite`，可切宿主内存，详见[使用指南](usage.md)） |
| 请求执行计划（M-06） | `src/search/routing.ts → buildRoutePlan` | 每次请求生成候选、角色、批次、预算与跳过原因；可复现签名用于复现与观测 |
| 执行记录（M-07/T-02..04） | `SearchMetrics.sourceMetrics / routePlan / criticalPath` | 测试与正式请求共用同一执行路径与回调 |
| 本地能力目录查询 | `src/capabilities/catalog.ts` / `src/capabilities/tool.ts` | 只读匹配当前搜索与抓取能力目录，MCP 只读工具 `search_capabilities`；不访问上游、不走搜索 runtime |

### 6.2 内置来源

- **原生商业源（`gateway.search`）**：`exa`、`tavily`、`firecrawl`、`zhihu`（站内）、`zhihu_web`（全网）。
  协议请求与解析在 `src/engines/native-clients.ts` / `src/engines/native/`；provider 元数据/配置/凭据在
  `src/engines/providers/native.ts`。知乎两入口支持 `general` 且共享 `account: "zhihu"` 与
  `secrets.search.zhihu.api_key`。其它凭据也可来自 `EXA_API_KEY` / `TAVILY_API_KEY` /
  `FIRECRAWL_API_KEY` / `ZHIHU_ACCESS_SECRET`。
- **DeepSeek**：继续使用 `gateway.upstream:deepseek`；提供 `capabilities`（general）与 `account`。
  未配置类别策略时也按统一路由模型参与。若需与 SearXNG 并发检索，在对应类别中将两者列为常驻源。
- **SearXNG**：实例在 `search.sources.<id>`（`type: searxng`）显式配置；未配置时不注册、不探测，不存在隐式默认或兜底实例。多个实例按实例 ID 选择并各自请求地址，不串地址。适配器把响应转换为 `SearchCandidate[]`（`ref` 为 `web@<url>`，可带规范化 `key` 与原始 `score`）和按原始下标对齐的 `display.items`，真实子引擎标签由适配器记录；可发现内部类别但不抢占扩展自有类别。
- **平台扩展**：`gateway.search` 扩展沿用 manifest/loader（私有配置/密钥/后端/类别覆盖）；无歧义短名，
  扩展源能力只来自 `capabilities(ctx)` 与 loader 归一化后的内部元数据，不保留 `routing()` / `runtime.plan()` 兼容路径。

**逐源替代依据（官方资料核对）**：以下来源均保留各自独立正式适配器，不在调用失败时回退到旧客户端或另一协议。当前通用 MCP 适配器只读取 `structuredContent`、输入仅支持 `query`/`limit` 路径映射，因此不会解析纯文本工具输出或高级参数。

| 来源 | 官方依据与已核对事实 | 处理结论 |
| --- | --- | --- |
| Exa | [Exa MCP 官方文档](https://exa.ai/docs/get-started/exa-mcp)：工具支持 advanced 类别与高级参数；响应为 JSON text 字段，没有 `structuredContent` | 通用映射不解析纯文本响应且未覆盖其类别、高级参数；保留独立正式适配器，非失败回退 |
| Tavily | [Tavily MCP 官方文档](https://docs.tavily.com/documentation/mcp)：托管 MCP 的 topic 不含 finance；成功响应结构未证实 | 未证实等价覆盖其能力与成功结构；保留独立正式适配器，非失败回退 |
| Firecrawl | [Firecrawl MCP 工具文档](https://docs.firecrawl.dev/mcp-server/tools)：托管工具需要 objective 与来源参数 | 当前通用 `query` / `limit` 输入映射未覆盖该要求；保留独立正式适配器，非失败回退 |
| 知乎 | [知乎统一 MCP 文档](https://developer.zhihu.com/docs?key=unified_mcp)：成功载荷结构未证实 | 未证实可由通用 MCP 映射替代；保留独立正式适配器，非失败回退 |
| DeepSeek | [DeepSeek 搜索文档](https://api-docs.deepseek.com/guides/search/)：官方搜索为 REST/服务端工具，未查到官方搜索 MCP | 不假定存在官方 MCP 替代；保留独立正式适配器，非失败回退 |

### 6.3 调度语义

- 常驻源与首批轮换并发启动；常驻源结果整个请求复用，不因轮换失败/空结果重复调用。
- 轮换按优先级与扇出分批；以**清洗后非空**判定本批贡献（D-04）；贡献后不再触发后续批次；
  独立贡献另行统计（由多个源共同贡献的同一单元不计独立贡献）。
- 兜底仅在无任何可用结果且预算允许时按顺序启动；已可用结果时绝不提前发送。默认每源每请求最多一次，显式多查询按[去重后的不同查询](gateway-protocol.md#41-显式模糊搜索)分别计算。
- 请求级统一预算 `search.request_timeout_ms`（或 `SearchParams.timeoutMs`）共享于全局排队、源级排队、
  上游调用、轮换与兜底；源级并发 `source_max_concurrent` / `source_concurrency` 与请求并发分开排队。
- 取消（`SearchParams.signal`）或预算耗尽后不发起新调用；释放信号量；迟到结果被忽略。
- `sourceMetrics` 的 `startedAtMs` / `endedAtMs` 与 `criticalPath.sourceIntervals` 都以本次请求入口为零点。全局排队计入时间线偏移，不计入源自身的 `callMs`。
- 错误沿用 `GatewaySearchResult` / `GatewaySearchError`，由公共分类端口归一化一次，支持可选 `category/source/status/upstreamCode/retryable/retryAfterMs/quotaExhausted/networkStage`；对外沿用 `SEARCH_*` 码。429 显示有效的 `Retry-After`，不推断额度耗尽、不永久封禁；明确额度耗尽按 `retry_interval`（或上游明确 `retryAfter`）等待，带明确等待的限流仅临时跳过；不做健康评分，其他失败只影响本次请求。空结果（合法空数组）是成功，不伪装成上游故障；部分失败保留失败源及原因并标记不完整；全部失败按公开码集合聚合（见 [网关协议](gateway-protocol.md) 6.2）。

### 6.4 配置与 CLI

```yaml
search:
  sources:
    web:
      type: searxng
      url: http://127.0.0.1:8888
      timeout_ms: 5000
  routing:
    default_role: rotating
    categories:
      news:
        mode: auto                 # auto | explicit
        resident: []
        rotating: [web]
        fallback: []
        exclude: []
        order: [web]
        fanout: 1
```

- `search.sources.<id>` 是实例注册入口；`search.routing` 按源 ID 引用。旧顶层 `searxng`、`search.routing.searxng_role`、`search.engines` 等启动即拒绝。
- `asg categories list|explain|route|clear` 与运行期共用 `buildSourceCatalog` / `buildRoutePlan`；
  冲突（同源多角色、纳入并排除、已知源不支持类别、未知/歧义源）报告配置路径与原因。
- 运行期和 bench 统一用 `createRuntimeSearchService` 创建服务。`scripts/bench-timing.ts` 使用 `bench/runtime.ts` 的正式工厂，装配同一套扩展、对象注册表与插件基础设施服务（缓存/索引/HTTP/抓取/浏览器/文件按配置可用性注入）。

### 6.5 本地能力目录与 `search_capabilities`

网关 MCP 暴露只读工具 `search_capabilities`（参数、返回结构和匹配规则的完整契约见 [网关协议](gateway-protocol.md) 6.3）。它按当前设置与已加载 provider / 扩展重建只读搜索源与抓取能力目录，不修改目录、不调用 `runtime.search` 或源预检；`query` 可选（省略/空白时列出全部，所有模式统一最长 256 字符），`match` 可选 `fuzzy`（默认，Fuse.js 多词 AND）/ `exact`（忽略大小写 NFKC 完整字段）/ `regex`（`iu`，限时 50ms），`tool` 可选 `search` / `fetch` / `object`（省略时全部返回），`limit` 为每页 1–50 的整数默认 10，`page` 为从 1 开始的页码默认 1。先按原规则筛选匹配排序去重再分页，返回 `structuredContent: { page, page_size, total, total_pages, results }` 与单个精简 `text` 内容块（列出页信息，不回显 `query` 原文；超出文本预算时省略其余条目并提示查看 `structuredContent`）；空目录第 1 页可读，越界时返回 `isError: true` 与包含 `CAPABILITY_PAGE_OUT_OF_RANGE` 的明确文本。每个结果项为 `{ tool, sourceId, displayName, description?, available, capability }`：`search` 的 `capability` 为 `{ category, requiresQuery, description?, aliases?, examples? }`，`sourceId` 可直接填入 `search` 的 `engines` 数组、`capability.category` 可直接填入 `categories` 数组；`fetch` 的 `capability` 为 `{ name, description?, aliases?, examples? }`；`object` 的 `capability` 为 `{ type, searchable, description?, refSyntax?, examples? }`，目录只列当前宿主已加载插件声明的对象类型（不扫描未加载/未启用插件），`web@` / `file@` 引用不依赖对象目录、可直接用 `fetch` 读取。空白查询与所有匹配均按稳定顺序输出；`total` 是分页前的匹配总数。

**元数据来源（均为本地声明，不向上游发现）：**

| 目录字段 | 本地来源 |
| --- | --- |
| `sourceId` / `displayName` / 搜索源 `aliases` | `EngineProvider` 的 `id` / `displayName` / `aliases`；配置的 `search.sources.<id>` 还可用 `display_name` / `aliases` 覆盖本地展示名与别名（缺省时 MCP 用实例 ID，SearXNG 用适配器默认展示名）；搜索源 `aliases` 除目录检索外也进入源目录参与源解析（显式 `engines`、路由与 CLI 源引用按精确 `sourceId` 优先，按源名 / 源 ID / 别名唯一匹配，歧义或未知拒绝）；V2 入口的 `displayName` / `aliases` 经 loader 归一化 |
| 源 `description` | 配置的 MCP/SearXNG 的 `description`；V2 用 `manifest.search_engines[].description`（loader 缺省回退入口 `description` / `manifest.description`）；内置 provider 的 `description` |
| 搜索 `capability` | `EngineProvider.capabilities(ctx)` 返回的 `SourceCapability`（`category` / `requiresQuery` / `description` / `aliases` / `examples`），以及 `src/search/categories.ts` 的原生类别定义（名称、别名、说明）；能力未提供 `description` 时回退到类别定义说明。`SourceCapability.aliases` 仅用于本地能力目录发现，不参与类别路由 |
| 抓取 `capability` | 本地通用抓取 `sourceId: "builtin:web"` 的能力（`html` / `text` / `pdf` / `binary`，见 `src/fetch/capabilities.ts`）、已加载 fetch provider 的可选 `capabilities`（`{ name, description?, aliases?, examples? }[]`，可省略）与已启用的原生商业抓取源 `native:tavily` / `native:firecrawl`（禁用原生源隐藏，缺凭据或配额耗尽/冷却时 `available: false`）；provider 的 `id` / `displayName` / `description` / `aliases` 作为外层源字段。普通 URL 插件匹配优先，未匹配时依次尝试原生商业抓取源并由内置 Web 兜底，详见[使用指南](usage.md)；内部 `FetchChannel.capabilities` 仍为字符串数组 |
| `tool` / `available` | 能力类型（`search` / `fetch`）与当前本地目录计算的启用/可用状态（`enabled`、`available` 与跳过原因）；不是上游实时健康探测结果 |

匹配范围：`search` 包括源名、源 ID、别名、类别（含原生类别别名与说明）、源说明、能力说明、能力别名与示例；`fetch` 包括 provider ID / 展示名 / 别名 / 说明与能力对象的 `name` / `description` / `aliases` / `examples`。`fuzzy` 默认使用 Fuse.js 多词 AND；`exact` 忽略大小写并按 NFKC 归一化后做完整字段相等匹配；`regex` 使用 `iu` 标志且单次执行限时 50ms；`query` 在所有模式下统一最长 256 字符；**不调用也不承诺语义模型或 embedding 语义召回**。结果按能力项去重（`search` 按 `(sourceId, category)`，`fetch` 按 `(sourceId, capability.name)`），优先 `available` 项与精确命中，其后按匹配分及稳定的 `sourceId` / 类别或能力名排序，与注册顺序无关。公开展示/说明文本及 fetch 能力名（`displayName`、`description`、`capability.name`、`capability.description`、`capability.aliases`、`capability.examples`）单字段或单条示例最多 500 字，`examples` 最多 10 条，并清洗敏感值；但 `sourceId`、搜索 `category` 及搜索源路由 `aliases` 等标识/路由字段原样保留、不被脱敏覆盖。不暴露 `provider`、`account`、`authHint`、`requires`、`skipReason`、`recall` 或私有配置，也不回显 `query` 原文。

短例（`structuredContent`）：

```json
{
  "page": 1,
  "page_size": 10,
  "total": 1,
  "total_pages": 1,
  "results": [
    {
      "tool": "search",
      "sourceId": "gateway.search:example",
      "displayName": "示例搜索",
      "available": true,
      "capability": {
        "category": "example",
        "requiresQuery": true,
        "description": "示例关键词搜索",
        "aliases": ["示例搜索", "关键词搜索"],
        "examples": ["数据库事务"]
      }
    }
  ]
}
```

**与 MCP 标准 `tools/list` 区分**：`tools/list` 是 MCP 客户端发现网关自身工具 schema 的协议方法；`search_capabilities` 是通过 `tools/call` 调用的网关只读工具，只返回搜索源/类别与抓取能力目录。它不枚举 MCP 工具，也不会对配置的 MCP 源自动调用 `tools/list` 或任何上游工具。
