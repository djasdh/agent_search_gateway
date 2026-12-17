# 引擎 Provider 注册层

本文说明网关两类引擎的分工、`EngineProvider` 协议，以及新增一个网关原生引擎时需要改什么。

## 1. 两类引擎

| 类别 | 归属 | 谁执行 | 启用状态存哪里 |
|---|---|---|---|
| searxng 引擎 | `EngineGroup = "searxng"` | searxng 进程 | `data/deps/searxng/settings.yml` 的 `engines[].disabled` |
| 网关原生引擎 | `gateway.reverse_image` / `gateway.search` / `gateway.upstream` | gateway（Node） | 内置源写 `gateway.yaml` 的 `search.*`；扩展源写 `extensions.<id>.config` |

- **searxng 引擎**由 searxng 自己执行；网关只负责改 settings.yml，然后把引擎名转发给 searxng。
- **网关原生引擎**由 gateway 自己执行。provider 同时提供 CLI 需要的元数据（名称、可用性、routing、requires）和运行期需要的调用实现。
- **通用上游**（`gateway.upstream`）是网关原生引擎中的特殊一类：不按类别路由，只在 general 查询与 searxng 并发，产出候选后交给跨源融合（ADR-0023）。

CLI 与运行期共享 `src/engines/types.ts` 里的 `EngineKind` / `EngineGroup` / `EngineRecord`；`src/cli/engines/types.ts` 只是重新导出这些公共类型，并保留 CLI 专属的 `EngineStore` 契约。

## 2. EngineProvider 协议

定义在 `src/engines/provider.ts`：

```ts
interface EngineProvider {
  id: string;              // `${group}:${name}`
  group: EngineGroup;
  name: string;
  kind: EngineKind;
  displayName: string;     // 面向用户/错误文案
  routing(ctx): string[];
  requires?: string[];     // secrets.… / secret:<name> / config:…（0.3.x 内置/兼容）
  requiresV2?: string[];   // 0.4.0 优先：扩展引擎的 V2 依赖声明
  available(ctx): boolean; // 前置条件（密钥 / 上游能力开关）
  enabled?(ctx): boolean;  // 引擎自身的启用状态
  enabledPath?: string[];  // 仅 0.3.x 兼容：gateway.search / gateway.upstream 写回 gateway.yaml 的布尔路径
  enabledPathV2?: string[]; // 0.4.0 优先：扩展引擎写回 extensions.<id>.config 的布尔路径
  runtime?: EngineRuntime;
  authHint?: string;

  // 搜索源能力/路由/运行状态（0.5+，全部可选，旧扩展缺省时按 routing() 兼容推导）
  capabilities?(ctx): Array<{
    category: string;
    own?: boolean;          // 自有类别；false/缺省认领原生类别
    requiresQuery?: boolean;// 热榜等自有类别可为 false
    options?: readonly string[];
    recall?: { mode: "count"; defaultLimit?: number; maxLimit?: number; adjustable?: boolean }
           | { mode: "page" | "source" };
    multiCategory?: boolean;// 是否能一次调用满足多个类别
  }>;
  account?: string;         // 共享计费/额度账户（如知乎站内/全网共用 zhihu）
  aliases?: readonly string[]; // 旧 SearXNG 引擎别名（迁移与防重复计费）
  timeoutMs?(ctx): number | undefined; // 源默认超时，服务层再与请求剩余预算取最小
}
```

`enabledPathV2` / `requiresV2` 是 0.4.0 的优先字段：扩展引擎的开关写到
`extensions.<id>.config.enabled`，依赖检查读 `extensions.<id>.*`。旧的 `enabledPath` /
`requires` 只在 0.3.x 兼容路径上使用；新插件不要只写旧字段。

`EngineProviderContext` 是 provider 唯一的输入：

```ts
{
  config: Record<string, unknown>;   // 与 gateway.yaml 同形的切片（内置实现使用）
  secrets: Record<string, unknown>;  // 与 secrets.yaml 同形的切片（内置实现使用）
  pluginConfig?: Readonly<Record<string, unknown>>; // 第三方 search 插件私有配置
  pluginSecrets?: Record<string, string>; // 第三方 search 插件密钥（已解析）
  logger?: Logger;
}
```

- CLI 传原始 `configPlain`（整份 gateway.yaml）与 secrets。
- 运行期传 `{ search }` 与 `{ search: { reverse_image: { saucenao: { api_key } }, deepseek: { api_key } } }`；
  扩展插件走 `pluginConfig` / `pluginSecrets`，不再读顶层平台段。
- provider 内部一律用 `asObject` / `dig` 读取，不依赖完整 schema 类型，因此两种调用方可以共用。
- 第三方 search 插件读取 `ctx.pluginConfig`：来源是 `gateway.yaml` 的
  `extensions.<manifest id>.config`，已按 manifest 的 `config_schema` 校验并补齐默认值，递归冻结。
- 第三方 search 插件读取 `ctx.pluginSecrets`：来源是 `secrets.yaml` 的
  `extensions.<manifest id>.<name>`，`env:NAME` 已解析，空值不注入。
  0.4.0 起不再读取 `extensions.<engineId>.<name>`。

`requires` 支持以下依赖：

- `secrets.a.b`：内置密钥，读 `secrets.yaml` 的 `a.b`；
- `secret:<name>`：扩展密钥，读 `secrets.yaml` 的
  `extensions.<manifest id>.<name>`；值为空（含解析后的 `env:` 为空）时
  `available()` 强制返回 false。`asg engines enable` 的依赖检查只认这一个键。
- `config:a.b`：配置依赖，读 `gateway.yaml`。

此外，`SearxngStore` 会为 `settings.yml` 中带 `api_key` 的引擎产出
`searxng.engines.<name>.api_key`（`about.require_api_key: false` 可显式关闭），
由 `asg engines enable` 按 `MISSING_SECRET` 处理；网关 provider 一般不需要声明它。

扩展引擎（`data/extensions` 加载的 provider）在 0.4.0 优先读 `requiresV2`：依赖路径以
`extensions.<manifest id>.*` 为准；只有插件没有提供 `requiresV2` 时才回退旧的
`requires`（0.3.x 兼容）。CLI 的 `asg engines enable` 使用同一优先级。

运行期分三种：

- `ReverseImageRuntime`：`kind: "reverse_image"`，`search(input, ctx, options?)` 返回统一的 `SourceCall`。前两参位置不变。
- `GatewaySearchRuntime`：`kind: "search"`，`plan(categories, ctx)` 判断类别是否命中，`search(query, options, ctx)` 返回 `GatewaySearchResult`。
- `GatewayUpstreamRuntime`：`kind: "upstream"`，`search(query, options, ctx)` 返回 `GatewaySearchResult`；没有 `plan()`，参与条件由运行期统一判断（见 3.2）。

### 2.1 召回与最终返回（0.5.1）

`num_results` 只控制最终选择。调度器按源、按类别解析 `recall_limit`，将目标放入 `options.recallLimit`。插件可以在 `config_schema` 定义私有配置，例如整数 `page_size`，由 `capabilities(ctx)` 读取已校验的 `ctx.pluginConfig`：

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

文本和搜图插件继续收到数字 `options.limit`，值为已解析的召回目标，目标缺省时为网关独立默认量。自主或分页源应使用 `options.recallLimit` 判断是否有目标。`options.signal` 可用于协作取消；插件自有超时由插件配置决定。反图与文本源共用这些可选字段，输入仍是 `ImageInput` 与查询串各自的原生形态。

## 3. 新增一个网关原生引擎

以新增「example 反查源」为例：

1. **同步源清单**（仅以图搜图源需要）
   - 在 `src/settings/gateway-sources.ts` 的 `GATEWAY_SOURCES` 与 `GATEWAY_SOURCE_SPECS` 加名字；
   - `settings/schema.ts` 的 `reverse_image.sources` 枚举会自动接受它。
2. **新建 provider 文件**
   - 路径：`src/engines/providers/example.ts`；
   - 导出 `exampleProvider: EngineProvider`，实现 `id/group/name/kind/displayName/routing/available` 与 `runtime`；
   - 配置读取走 `ctx.config.search.reverse_image...`，密钥读取走 `ctx.secrets...`。
3. **注册**
   - 在 `src/engines/registry.ts` 的 `ENGINE_PROVIDERS` 数组加一行 `exampleProvider`；
   - 模块加载时会检查 id 唯一，重复直接抛错。

不需要改 CLI 命令、`GatewayStore` 或 `service.ts`。CLI 的 `asg engines list` 会通过 `providersForGroup("gateway.reverse_image")` 自动出现该源，运行期也会按 `search.reverse_image.sources` 自动分发。

文本源（`gateway.search`）同理：新建 provider、在 registry 注册，并声明 `enabled(ctx)` 与
`enabledPathV2`（0.4.0 扩展源如 `["extensions","weibo","config","enabled"]`；旧
`enabledPath` 仅用于 0.3.x 兼容）。CLI 的 `GatewayStore` 会按 `enabledPathV2` 自动读写，
运行期按 `providersForGroup("gateway.search")` 依次询问 `enabled()` / `plan()`，不需要再改
store 或 `service.ts`。**内置 provider** 如果带独立配置段，仍需在 `settings/schema.ts`
增加对应 schema；复用现有配置段则不必。第三方扩展不需要改核心 schema：用 manifest 的
`config_schema` 声明私有配置（见 3.1）。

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

- `routing` 按 **engineId** 读取，只对 `group: "gateway.search"` 的文本源生效；
  图搜源的 `routing()` 固定为 `source`，不会被覆盖。
- `config` 按 **manifest id** 读取，交给 manifest 的 `config_schema` 校验并补默认值，
  再以 `ctx.pluginConfig` 注入插件的 `routing()` / `available()` / `enabled()` / `runtime`。
  配置未声明 schema 时原样透传；空对象不注入。
- `secrets` 只认 manifest id：`extensions.<manifest id>.<name>`（见第 2 节 `secret:<name>`）。

有 `routing.category` / `routing.hot_category` 时，loader 包装 provider：

- `routing()` 返回已设置的 `category:<值>`（不再调用插件自身的 `routing()`）；
- `runtime.kind === "search"` 时由宿主生成的 `plan()` 覆盖插件 plan，优先级为
  **hot 命中 → `{ hot: true }`，普通类别命中 → `{ hot: false }`，都不中 → `undefined`**；
- 类别匹配大小写不敏感、按逗号分隔，与插件 SDK 的 `hasCategory` 一致。

0.4.0 的扩展引擎用 `enabledPathV2` / `requiresV2` 指向自己的私有配置，让
`asg engines enable/disable` 直接写回 `gateway.yaml`（`GatewayStore` 只按路径写布尔值，
不关心它属于哪个段）：

```ts
enabledPathV2: ["extensions", "example", "config", "enabled"],
requiresV2: ["config:extensions.example.config.enabled"],
enabled: (ctx) => ctx.pluginConfig?.enabled !== false,
```

对应 `config_schema` 里声明 `enabled: { "type": "boolean", "default": true }`，
用户也可以直接用 `asg extensions config example --set enabled=false` 修改同一个开关。

官方微博插件（0.2.2）的等价写法：搜索源开关是 `search.enabled`，但依赖插件总开关
`config.enabled`：

```ts
enabledPathV2: ["extensions", "weibo", "config", "search", "enabled"],
requiresV2: ["config:extensions.weibo.config.enabled"],
```

旧的 `enabledPath` / `requires` 只在 0.3.x 兼容路径上使用；0.4.0 起新插件不要只写旧字段。

`--clear` 会删除 `extensions.<engineId>.routing`，插件恢复自己的默认 `routing()` 与 `plan()`。
没有路由 / 配置 / 密钥的插件不会被包装，行为与插件自身实现完全一致。

### 3.2 通用上游（`gateway.upstream`）

当前内置 `gateway.upstream:deepseek` 只认领 `general`，按类别角色调度，直接请求上游（ADR-0023）。

```ts
interface GatewayUpstreamOptions extends SourceSearchOptions {
  limit: number;
  minScore?: number;
  language?: string;
  safeSearch?: string;
}

interface GatewayUpstreamRuntime {
  kind: "upstream";
  search(
    query: string,
    options: GatewayUpstreamOptions,
    ctx: EngineProviderContext,
  ): Promise<GatewaySearchResult>;
}
```

参与条件（全部满足才调用）：

1. `enabled(ctx) === true`；
2. `available(ctx) === true`（密钥解析后非空）；
3. 不是反向图搜；
4. `query.trim() !== ""`；
5. `categories` 为空，或规范化后只包含 `general`；
6. 类别策略或显式源选择允许本次调用。

provider 的 `available()` 必须先用 `resolveSecretValue` 解析 `env:` 再判空（CLI 传入的
可能是 `env:DEEPSEEK_API_KEY` 原文）；`enabled()` 严格要求
`search.deepseek.enabled === true`，缺省为 false。

`minScore` 由 provider 在**源内**处理：raw 按 `rerank_score / 3 >= minScore` 过滤，
harness 忽略它；服务层不再对上游结果做全局 `minScore` 过滤。空结果返回
`ok: true, results: []`；调用失败返回 `ok: false`，由服务层静默降级并追加说明。

融合规则：

- 至少两个源有清洗后的有效候选时做**源内名次归一化**：第 1 名 `1.0`，第 2 名 `(n - 1) / n`，最后一名 `1 / n`；
- 按规范化 URL 去重合并：`engines` 取并集，`content` / `title` /
  `publishedDate` 空则补齐，`score` 取较大值；
- 最终按 `score × engine_boost` 稳定降序；`engine_boost` 先看 `engines`，再看
  `engine`。多上游分支不再调用 `rerankResults`，避免二次 boost；
- raw 的官方 `rerank_score` 只用于源内排序与源内 `min_score`；harness 没有原始分，
  不参与 `min_score`，但同样通过名次归一化获得跨源可比的分数；
- 部分源失败时保留可用候选并提示；SearXNG 失败且其他源均无有效候选时返回错误；
- 启用但不可用（如未配 key）或任一源失败时，本次结果**不写缓存**；
- `SearchMetrics.generalUpstreams` 记录每个通用上游的 `id / ok / results / ms /
  error`（仅多上游分支填充）。

CLI 支持 `asg engines list/enable/disable/secret`，类别角色通过 `asg categories route` 管理。该组只允许内置 provider。

新增内置通用上游需要：provider 文件、`registry.ts` 注册行、`settings/schema.ts` 的
配置段与 `settings/secrets.ts` 的密钥段；运行期参与条件与融合逻辑由服务层统一处理。

## 4. CLI 与运行期如何消费

### CLI

`src/cli/engines/stores/gateway.ts`：

- 遍历 `providersForGroup("gateway.reverse_image")` 生成记录：`id/name/kind` 直接取 provider，`enabled` 由 `search.reverse_image.sources` 决定，`available/routing/requires` 调 provider；
- 遍历 `providersForGroup("gateway.search")` 生成记录，`enabled` / `available` / `routing` / `requires` 全部来自 provider（含 loader 施加的 `extensions` 覆盖）；
- 遍历 `providersForGroup("gateway.upstream")` 生成记录，`enabled` 按 provider 的 `enabledPath`（内置源，如 `search.deepseek.enabled`）读取；
- **写入仍由 store 负责**：reverse_image 增删 `sources` 数组；文本源按 `enabledPathV2`（扩展）/ `enabledPath`（内置）写布尔值，通用上游按 `enabledPath` 写。provider 不碰 YAML。

### 运行期

`src/search/service.ts`：

- 内置源与插件由同一注册表进入能力目录、类别计划和调度器。显式指定源时仅执行所选集合；类别配置的 `mode: explicit` 限定允许集合，集合内仍按常驻、轮换及兜底规则执行。
- 搜图插件通过 `gateway.search` 声明原生 `images` 能力；反图插件通过 `gateway.reverse_image` 接收 URL 或本地图片字节，在 `search.reverse_image.sources` 中使用注册短名。未设置反图类别策略时，配置的反图源与 SearXNG 默认并发。仅指定插件时不调用 SearXNG。
- 清洗后只有一个贡献源时保留原始分，另一源为空不会改变排序。反图保留原始匹配分，其他多源按名次融合。图片与反图不进行文本向量召回；文本聚合支持语义重排、语料召回和 MMR。可替换源的对照测试见 `__tests__/source-rerank-{text,image,semantic}.test.ts`。

## 5. 注册边界

当前是**编译期静态注册**：

- `registry.ts` 直接 import 内置 provider，构建时全部打包；
- id 重复属于编程错误，模块加载即 throw；
- 内置 provider 没有动态发现；第三方扩展通过 `data/extensions` 加载 search 引擎（见 `docs/extensions.md`），再以 overlay 形式合并进注册表。

`extensions.<engineId>.routing` 只覆盖路由/类别判断，不改变 provider 的启用状态；启用/禁用
仍由 `asg engines enable/disable` 按 provider 的 `enabledPathV2`（扩展）或 `enabledPath`
（内置源写 `search.*`）写入。

当前已知边界：

- 新文本源如果带独立配置段，**内置 provider** 仍需同步 `settings/schema.ts`；
  第三方扩展改用 manifest 的 `config_schema` + `extensions.<id>.config`，不再改核心 schema。
- 通用上游（`gateway.upstream`）v1 只内置：`extensions/loader.ts` 不把该组加入第三方
  allowlist；新增内置源需同时改 `settings/schema.ts` 与 `settings/secrets.ts`。
- 以图搜图源仍需同步 `GATEWAY_SOURCES` / `GATEWAY_SOURCE_SPECS`，schema 枚举才能接受新名字。

## 6. 能力目录、类别路由与调度（搜索源组件化）

### 6.1 模型分工

| 模型 | 实现位置 | 说明 |
|---|---|---|
| 类别定义（M-01） | `src/search/categories.ts` | 原生类别清单（`general/news/finance/images/science/academic/...`）；自有类别来自源能力声明 |
| 搜索源定义（M-02） | `EngineProvider` + `src/engines/registry.ts` | 沿用现有注册入口，无平行注册体系 |
| 能力声明（M-03） | `EngineProvider.capabilities?()` | 缺省时从 `routing()` + `runtime.plan()` 兼容推导；扩展旧写法继续可用 |
| 生效类别/源索引（C-04） | `src/engines/source-catalog.ts` | 每次请求/CLI 查询现建；冲突声明被拒绝并报告冲突类别与涉及源 |
| 路由策略（M-04） | `gateway.yaml → search.routing` | 只保存源标识/模式/角色/顺序/排除/扇出，不保存实例/凭据/健康/结果 |
| 运行状态（M-05） | `src/search/source-state.ts` | 共享账户额度、限流冷却、并发占用、健康；临时故障不改写能力/偏好/角色 |
| 请求执行计划（M-06） | `src/search/routing.ts → buildRoutePlan` | 每次请求生成候选、角色、批次、预算与跳过原因；可复现签名进缓存键 |
| 执行记录（M-07/T-02..04） | `SearchMetrics.sourceMetrics / routePlan / criticalPath` | 测试与正式请求共用同一执行路径与回调 |

### 6.2 内置来源

- **原生商业源（`gateway.search`）**：`exa`、`tavily`、`firecrawl`、`zhihu`（站内）、`zhihu_web`（全网）。
  协议请求与解析在 `src/engines/native-clients.ts` / `src/engines/native/`；provider 元数据/配置/凭据在
  `src/engines/providers/native.ts`。Exa/Tavily 支持 `general/news/finance`（官方 `category`/`topic`），
  Firecrawl 支持 `general/news`（`sources`），知乎两入口支持 `general` 且共享 `account: "zhihu"`
  与 `secrets.search.zhihu.api_key`。凭据也可来自 `EXA_API_KEY` / `TAVILY_API_KEY` /
  `FIRECRAWL_API_KEY` / `ZHIHU_ACCESS_SECRET`。
- **DeepSeek**：继续使用 `gateway.upstream:deepseek`；提供 `capabilities`（general）与 `account`。
  未配置类别策略时也按统一路由模型参与。若需与 SearXNG 并发检索，在对应类别中将两者列为常驻源。
- **SearXNG**：可选聚合源，在目录中以虚拟源 `searxng` 出现，默认 `fallback`；不探测 `/config` 除非
  请求显式依赖 SearXNG（或它实际被调度执行）。可发现内部类别但不抢占扩展自有类别。
- **平台扩展**：`gateway.search` 扩展沿用 manifest/loader（私有配置/密钥/路由覆盖）；无歧义短名、
  旧 `routing()` 与 `runtime.plan()` 兼容路径保留。

### 6.3 调度语义

- 常驻源与首批轮换并发启动；常驻源结果整个请求复用，不因轮换失败/空结果重复调用。
- 轮换按优先级与扇出分批；以**清洗后非空**判定本批贡献（D-04）；贡献后不再触发后续批次；
  独立贡献另行统计（共享 URL 不计独立贡献）。
- 兜底仅在无任何可用结果且预算允许时按顺序启动；已可用结果时绝不提前发送；每源每请求最多一次。
- 请求级统一预算 `search.request_timeout_ms`（或 `SearchParams.timeoutMs`）共享于全局排队、源级排队、
  上游调用、轮换与兜底；源级并发 `source_max_concurrent` / `source_concurrency` 与请求并发分开排队。
- 取消（`SearchParams.signal`）或预算耗尽后不发起新调用；释放信号量；迟到结果被忽略。
- 错误沿用 `GatewaySearchResult` / `GatewaySearchError`，支持可选 `source/status/upstreamCode/retryable/
  retryAfterMs/quotaExhausted`；对外沿用 `SEARCH_*` 码。`429` 只进入限流冷却；上游明确额度耗尽时按
  `account` 共享到后续请求。空结果成功不伪装成上游故障；部分失败保留失败源信息并标记不完整。

### 6.4 配置、迁移与 CLI

```yaml
search:
  routing:
    default_role: rotating
    searxng_role: fallback
    categories:
      news:
        mode: auto                 # auto | explicit
        resident: [gateway.search:exa]
        rotating: [gateway.search:tavily, gateway.search:firecrawl]
        fallback: [searxng]
        exclude: []
        order: [gateway.search:exa, gateway.search:tavily]
        fanout: 1
```

- `asg categories list|explain|route|clear` 与运行期共用 `buildSourceCatalog` / `buildRoutePlan`；
  冲突（同源多角色、纳入并排除、已知源不支持类别、未知/歧义源）报告配置路径与原因。
- `asg migrate search-sources` 检查/应用/回滚旧 `search.engines` 列表与 SearXNG 商业凭据：保留原选择范围
  （显式模式）、无法映射旧引擎保留为 `searxng:<name>` 并告警、不同现有密钥不覆盖、幂等、备份文件 0600、
  报告不输出密钥；应用时启用原生源并停用本地 SearXNG 重复商业引擎；回滚恢复原配置且额度台账不动。
- 运行期/bench 统一用 `src/search/runtime-service.ts → createRuntimeSearchService` 创建服务。
