# Extension V2 接口契约

- 状态：运行期唯一契约
- 当前版本：0.7.0 只接受 V2 manifest（`asg-extension.json`，`api_version: 2`）；静态适配器仓库分发格式见 [适配器仓库协议](adapter-repository-contract.md)，运行时安装与 Python 接口见 [适配器运行时契约](adapter-runtime-contract.md)
- 本文描述现行 V2 接口

---

## 0. 范围

本文定义：

- V2 manifest 自描述（含可选业务对象声明）
- 运行时 `FetchProvider` / `FetchChannel` / `EngineProvider` 接口
- 业务对象读取入口 `resolve`
- catalog 只读模型
- setup 钩子接口
- 存储与配置接口与基础设施服务（`ctx.cache` / `ctx.index` / `ctx.http` / `ctx.fetch` / `ctx.browser` / `ctx.files` / `ctx.mcp`）
- CLI 对外语义

本文不定义：

- 官方平台插件实现
- setup 内部实现细节
- GUI

---

## 1. 术语与边界

### 1.1 四个实体

| 实体 | 含义 | 是否可安装 |
| --- | --- | --- |
| `extension` | 扩展包，manifest + entry | 是 |
| `backend` | 扩展拥有的外部依赖 | 是，由 setup 管理 |
| `fetch channel` | 扩展暴露的抓取通道 | 否，运行时路由 |
| `search engine` | 扩展暴露的搜索源 | 否，运行时 provider |

V2 不再用 `plugin` 指代安装单元。

### 1.2 最终态约束

- `src/` 不出现具体第三方平台、站点、CLI、后端名。
- 平台、通道、搜索源、后端元数据全部来自扩展 manifest。
- 扩展文件层不依赖 CLI、server、settings、fetch、engines、search。
- 运行时通过独立 adapter 接入 fetch / engines。
- 官方扩展实现不在本仓库。

### 1.3 层级

```text
extensions/domain     纯类型、manifest、校验、catalog 模型
extensions/store      文件布局、安装/卸载、catalog 读取
extensions/setup      setup 子进程与宿主能力
extensions/runtime    fetch / engines 运行时 adapter
cli adapter           命令、输出、错误码、重启
```

依赖方向：

```text
cli / server / runtime adapter
        ↓
extensions 公共 API
        ↓
domain / store / setup
```

反向禁止：

- `domain` / `store` / `catalog` / `manifest` / `setup` 不得 import CLI、server、settings、fetch、engines、search。
- 其他模块不得直接 import extensions 内部实现。

---

## 2. Manifest

文件名：

```text
asg-extension.json
```

### 2.1 共享描述接口

```ts
/** 实体级人类可读摘要；只用于展示，不参与解析。 */
interface Described {
  /**
   * 展示优先级：
   * 实体自己的 description
   * -> 所属扩展的 description
   * -> 空字符串
   */
  description?: string;
}
```

### 2.2 V2 manifest

```ts
interface ExtensionManifestV2 extends Described {
  /** 扩展唯一 ID；同时是 data/extensions/<id> 目录名，安装后不可变。 */
  id: string;

  /** 展示名；只用于列表和目录，不参与路径或身份解析。 */
  name: string;

  /** 语义化版本；Release tag 去掉 v 后必须一致。 */
  version: string;

  /** 契约版本；V2 固定为 2。 */
  api_version: 2;

  /** 扩展能力：search/fetch 分别要求入口导出 engine/fetch；可为空数组（仅声明对象时）。 */
  provides: ("search" | "fetch")[];

  /** 单文件 ESM 入口；相对扩展目录，不能带路径分隔符。 */
  entry: string;

  /** 外部依赖声明；省略或空数组表示无外部后端。 */
  backends?: ExtensionBackend[];

  /** 抓取通道声明；省略或空数组表示不声明 fetch 通道。 */
  fetch_channels?: ExtensionFetchChannel[];

  /** 搜索源声明；可选，提供本地展示名与能力目录说明（供 search_capabilities 检索）。 */
  search_engines?: ExtensionSearchEngine[];

  /** 业务对象声明；可选，非空时入口需导出 resolve。 */
  objects?: ExtensionObjectDefinition[];

  /** 需要的基础设施服务；可选，省略或 [] 表示不使用，拒绝重复与未知项。 */
  services?: ExtensionService[];

  /** 扩展私有配置的 JSON Schema 子集；值写入 extensions.<id>.config。 */
  config_schema?: Record<string, unknown>;
}

/** 服务声明只授权运行期基础设施，不改变 provides 或入口导出要求。 */
type ExtensionService = "cache" | "index" | "http" | "fetch" | "browser" | "files" | "mcp";
```

### 2.3 Backend

```ts
interface ExtensionBackend extends Described {
  /** 后端 ID；扩展内唯一；用于 setup 的 backendDir(id) 和 backends.json 键。 */
  id: string;

  /** 展示名；不参与身份解析。 */
  name: string;

  /** 旧输入别名；用于兼容历史配置/密钥键，不参与安装路径。 */
  aliases?: string[];
}
```

### 2.4 Fetch channel

```ts
interface ExtensionFetchChannel extends Described {
  /** 规范通道 ID：platform:channel；同一扩展内所有 channel 的 platform 必须一致。 */
  id: string;

  /** 展示名；缺省用 id。 */
  name?: string;

  /** 该通道拥有的 backend id；缺省 [] 表示无外部后端；同一 backend 不能出现在多个 channel。 */
  backends?: string[];

  /** 通道输入别名；不能映射到不同 channel。 */
  aliases?: string[];
}
```

### 2.5 Search engine

```ts
interface ExtensionSearchEngine extends Described {
  /** 规范搜索源 ID：group:name；group 只能是 gateway.search / gateway.reverse_image。 */
  id: string;

  /** 展示名；入口 displayName 优先，缺省回退 manifest.name。 */
  name?: string;

  /** 可选；仅供单类别搜索能力的展示/发现补充，不参与选源与路由。 */
  discovery?: {
    /** 单类别搜索能力的发现说明；覆盖该能力原 description。 */
    description?: string;
    /** 单类别搜索能力的发现别名；只进入 capability.aliases，不进入源路由别名。 */
    aliases?: string[];
  };
}
```

- `description` 来自共享 `Described`（可选字符串），用于本地能力目录工具 `search_capabilities` 的检索与展示；它不声明运行期类别或能力（以入口 `capabilities(ctx)` 为准）。
- `displayName` 解析优先级：入口 `engine.displayName` → `search_engines[].name` → `manifest.name`；`description` 解析优先级：`manifest.search_engines[].description` → 入口 `engine.description` → `manifest.description`。
- `discovery` 可选，只作用于单类别搜索能力的展示/发现：仅当入口 `capabilities(ctx)` 返回的全部能力经规范化后属于同一类别时，loader 用 `discovery.description` / `discovery.aliases` 覆盖该能力对应的 `description` / `aliases`；未提供的字段保持原值。多类别（或含无效类别项）时忽略 `discovery`，不覆盖各类别的独立说明与别名。
- `discovery` 不改变 `category` / `requiresQuery` / `own` / `multiCategory` / `examples` / `recall`，不进入 `engine.aliases` 或源目录的 `aliases`，因此不参与选源、显式 `engines` 解析或类别路由；其说明与别名按能力公开元数据脱敏。
- 这些字段只作本地元数据：加载与查询不访问上游，不自动调用上游 MCP `tools/list`，也不替代 `capabilities(ctx)` 的能力声明。详见 [网关协议](gateway-protocol.md) 6.3。

### 2.6 业务对象（objects）

```ts
interface ExtensionObjectDefinition extends Described {
  /** 对象类型；必填，非空且同一插件内唯一。 */
  type: string;

  /** 对象业务别名；仅用于发现。 */
  aliases?: string[];

  /** 引用写法说明；可选。 */
  ref_syntax?: string;

  /** 声明该类型可作为本插件搜索的范围，默认关闭。 */
  searchable?: boolean;

  /** 引用示例；可选，元素必须是字符串。 */
  examples?: string[];

  /** 对象数据 schema；必填对象；只作声明元数据，不走 config_schema 校验。 */
  schema: Record<string, unknown>;
}
```

- `objects` 可省略或为空；声明非空时，`id` 不能是网关保留的 `web` / `file`。
- `type` 必填且插件内唯一；`schema` 必填且必须是对象。
- `schema.type` 为 `"array"`，或 `schema.type` 是包含 `"array"` 的数组时，必须声明 `schema.items`。
- `aliases` 可选，元素必须是非空白字符串。别名只参与该对象的本地与仓库发现，不替代 `type`、引用地址或安装 ID，也不改变 `searchable`。
- `description` / `ref_syntax` / `examples` 可选。用 `description` 说明引用参数的含义及获取方式，`ref_syntax` 给出模板，`examples` 给出完整引用字符串数组。
- `schema` 仅保留作为对象发现元数据：网关不按它校验私有配置或 `resolve` 返回的 `data`，也不把它当 `config_schema` 解析。当前声明保存在 loader / 运行时 `ObjectPlugin.objects` 中，尚未进入 CLI/Catalog 展示面。
- 对象按 `<manifest.id>@<address>` 寻址，由入口可选导出的 `resolve` 读取（见 3.4）。

### 2.7 校验规则

当前 `src/extensions/manifest.ts` 在 manifest 解析阶段强制校验：

- `api_version` 必须为 `2`。
- `id`、`version`、`entry`、`provides` 按现有扩展规则校验；`provides` 可为空数组。
- `objects` 可省略；非空时 `id` 不能为 `web` / `file`，`objects[].type` 非空且插件内唯一。
- `objects[].schema` 必填对象；`schema.type` 为 `"array"` 或包含 `"array"` 时必须声明 `schema.items`；`examples` 必须是字符串数组。
- `objects[].schema` 不做 `config_schema` 深度校验，也不会在运行时按它校验 `data`。
- `search_engines[].discovery` 可省略；声明时必须是对象，`description` 如提供必须为非空白字符串，`aliases` 如提供必须是非空白字符串组成的数组；非法类型直接拒绝（未知字段仍按本节末规则忽略）。
- `services` 可省略或为 `[]`；元素只能是上面的 `ExtensionService`，重复元素与未知服务名直接拒绝。`provides` 语义不变，`services` 不代表搜索/抓取/对象能力，也不改变安装或 `setup`。
- `config_schema` 按配置 schema 子集校验。

以下为规范约束；当前 manifest 解析与运行时加载不强制（兼容优先，后续若收紧会另行说明）：

- `backends[].id` 唯一。
- `backends[].aliases` 非空、去重。
- `fetch_channels[].id` 必须为 `platform:channel`。
- 同一扩展内所有 channel id 的 platform 前缀必须一致。
- `fetch_channels[].backends` 可省略或为空；非空时元素唯一、必须存在于 `backends[]`、不能跨 channel 共用。
- 一个 backend 可以不被任何 channel 引用。
- channel alias 不能映射到不同 channel。
- `search_engines` 可省略；声明时用于本地展示与能力目录元数据（展示名与 `description`），`id` 必须为 `gateway.search:*` 或 `gateway.reverse_image:*`；运行时仍以入口 `engine` 为准。
- `search_engines[].discovery` 仅用于单类别搜索能力的展示/发现，不改变选源、类别路由或各类别的独立语义；多类别时忽略。
- search engine id 在同一扩展内唯一。
- `backends` 非空时 entry 应导出 `setup`；该导出由 CLI 的 setup 阶段执行并检查（`--no-setup` 可跳过执行），manifest 解析与运行时加载不检查。

未知字段会被忽略，但不要依赖这一点。

### 2.8 示例：完整自描述

```json
{
  "id": "example-plugin",
  "name": "Example",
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
      "description": "示例搜索源",
      "discovery": {
        "description": "示例搜索源的单类别能力说明",
        "aliases": ["示例搜索", "Example"]
      }
    }
  ],
  "objects": [
    {
      "type": "example.item",
      "description": "读取商品详情。id 是商品编号，取自商品搜索结果 ref 中 item= 后的值。",
      "aliases": ["商品详情", "产品信息"],
      "ref_syntax": "example-plugin@item={id}",
      "examples": ["example-plugin@item=123"],
      "schema": {
        "type": "object",
        "properties": {
          "id": { "type": "string" }
        },
        "required": ["id"]
      }
    }
  ],
  "services": ["cache"],
  "config_schema": {
    "type": "object",
    "properties": {
      "enabled": {
        "type": "boolean",
        "default": true,
        "description": "总开关"
      }
    }
  }
}
```

### 2.9 示例：无后端

```json
{
  "id": "example-http",
  "name": "Example HTTP",
  "version": "0.2.0",
  "api_version": 2,
  "provides": ["fetch"],
  "services": ["http"],
  "entry": "index.mjs",
  "fetch_channels": [
    {
      "id": "example:http",
      "name": "Example HTTP",
      "description": "纯 JS/HTTP 抓取"
    }
  ]
}
```

---

## 3. 运行时接口

### 3.1 FetchProvider

```ts
interface FetchCapability {
  /** 能力名称（必填，非空）。 */
  name: string;

  /** 能力说明；可选。 */
  description?: string;

  /** 能力别名；可选。 */
  aliases?: readonly string[];

  /** 能力示例；可选。 */
  examples?: readonly string[];
}

interface FetchProvider {
  /** 运行时扩展 ID；必须等于 manifest.id；provider 身份统一使用本字段，FetchCapability.name 保留。 */
  id: string;

  /** 平台回退值；缺省时由 manifest channel 前缀或 manifest.id 决定。 */
  platform?: string;

  /** 展示名；缺省由 manifest.name 决定。 */
  displayName?: string;

  /** 源说明（本地能力目录元数据）；可选。 */
  description?: string;

  /** 源别名（本地能力目录元数据）；可选。 */
  aliases?: readonly string[];

  /** 抓取能力说明；可省略（省略时为 []）。description / aliases / examples 均可选。 */
  capabilities?: readonly FetchCapability[];

  /** 纯 URL 判断是否接管；不读配置、正常不应抛错；抛错时中止本次抓取请求。 */
  match(url: URL): boolean;

  /** 实际抓取实现；配置和密钥通过 ctx 注入。 */
  fetch(url: URL, ctx: FetchProviderContext): Promise<FetchProviderResult>;

  /** 可选运行通道对象（规范约束：存在时 id 集合应与 manifest.fetch_channels 一致；当前 loader 不读取或校验该字段）。 */
  channels?: readonly FetchChannel[];
}
```

### 3.2 FetchChannel

```ts
interface FetchChannel {
  /** 规范通道 ID：platform:channel；按规范应与 manifest 对应项一致（当前 loader 不校验 channels）。 */
  id: string;

  /** 从 id 前缀派生。 */
  platform: string;

  /** 从 id 后缀派生。 */
  channel: string;

  /** 展示名。 */
  displayName: string;

  /** 实现形态；只在运行时使用，不写 manifest。 */
  kind: "cli" | "http" | "session";

  /** 通道能力名数组；只在运行时使用，不写 manifest（内部仍为字符串数组，独立于 FetchProvider 的能力说明对象）。 */
  capabilities: readonly string[];

  /** 通道输入别名；只在运行时使用。 */
  aliases?: readonly string[];

  /** 可选健康探测。 */
  probe?(ctx: ChannelContext): Promise<ChannelProbe>;

  /** 可选资源释放。 */
  dispose?(): Promise<void>;
}
```

### 3.3 EngineProvider

```ts
interface EngineProvider {
  /** `${group}:${name}`；必须与 `group` / `name` 保持一致。 */
  id: string;

  /** 搜索源分组；只允许 gateway.search / gateway.reverse_image。 */
  group: "gateway.search" | "gateway.reverse_image";

  /** 搜索源名；与 id 后缀一致。 */
  name: string;

  /** 展示名。 */
  displayName: string;

  /** 源能力及使用场景说明（本地能力目录元数据）。 */
  description?: string;

  /** 同一搜索源的别名（目录检索与源解析）。 */
  aliases?: readonly string[];

  /** 运行期能力；不写入 manifest。 */
  runtime: EngineRuntime;

  /** 必填；按类别声明能力与召回行为，从 ctx.pluginConfig 读取源默认值。 */
  capabilities(ctx): readonly SourceCapability[];

  /** 可选可用性检查。 */
  available?(ctx): boolean;

  /** 可选启用状态。 */
  enabled?(ctx): boolean;

  /** loader 归一化后的内部启用路径；扩展入口声明的是 enabledPathV2。 */
  enabledPath?: readonly string[];

  /** loader 归一化后的内部依赖声明；扩展入口声明的是 requiresV2。 */
  requires?: readonly string[];
}

interface EngineRuntime {
  kind: "search" | "reverse_image";
  search(
    query: string,
    options: SourceSearchOptions,
    ctx: EngineProviderContext,
  ): Promise<GatewaySearchResult>;
}

interface SourceSearchOptions {
  categories: readonly string[];
  recallLimit?: number;
  signal: AbortSignal;
  language?: string;
  safesearch?: string;
}

type LineRange = readonly [number, number];

type SearchCandidate = {
  ref: string;
  text: string;
  key?: string;
  version?: string;
  score?: number;
} & (
  | { ranges?: readonly LineRange[]; range?: never }
  | { range: LineRange; ranges?: never }
);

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

interface SearchDisplay {
  /** 原始 results 下标，与 ref 无关。 */
  items?: (SearchDisplayItem | null)[];
  answers?: (string | { answer: string; url?: string })[];
  corrections?: string[];
  suggestions?: string[];
  infoboxes?: { infobox?: string; content?: string; urls?: { title?: string; url?: string }[] }[];
}

type GatewaySearchResult =
  | { ok: true; results: SearchCandidate[]; latencyMs: number; billing?: GatewayBillingInfo; display?: SearchDisplay }
  | { ok: false; error: GatewaySearchError; latencyMs: number; billing?: GatewayBillingInfo };

interface GatewayBillingInfo {
  upstreamCalls?: number;
  usage?: Array<{ unit: string; amount: number }>;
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
```

外部 engine 必填 `capabilities` 与 `runtime.search`，`id` 必须为 `${group}:${name}`；
`runtime.kind` 只允许 `"search"` / `"reverse_image"`。`options` 只包含上列字段，没有
`limit` / `hot` / `timeoutMs`；内部字段统一 camelCase，`SourceCapability` 没有 `options` 字段。
入口既有搜索接口（`id` / `group` / `name` / `runtime.search` / `capabilities` 等）保持不变。

**本地能力目录元数据**：网关 MCP 只读工具 `search_capabilities` 检索本地搜索源、抓取与对象能力目录（`query` 可选，最长 256 字符；`match` 可选 `fuzzy` 默认混合检索 / `exact` 忽略大小写 NFKC 完整字段 / `regex` `iu` 限时 50ms；`tool` 可选 `search` / `fetch` / `object`；`limit` 每页 1–50 默认 10，`page` 默认 1），不执行插件搜索、抓取或对象读取，也不自动调用上游 MCP `tools/list`。本地 `tool=object` 目录仅列当前宿主已加载插件声明的对象类型；`web@` / `file@` 引用可直接用 `fetch` 读取。它使用扩展声明的以下公开元数据：

- `manifest.objects[]` 对应 `object` 能力，`sourceId` 是 `manifest.id`，`capability` 为 `{ type, searchable, description?, aliases?, refSyntax?, examples? }`。`refSyntax` 来自 `ref_syntax`；对象别名与说明、引用模板、示例在本地检索前清洗。
- `manifest.search_engines[].description`（缺省回退入口 `engine.description` / `manifest.description`）作为源说明；`displayName` 按 2.5 优先级；入口 `aliases` 进入源目录，既用于能力目录检索，也参与显式选源/路由等源标识解析（精确 `sourceId` 优先，按源名 / 源 ID / 别名唯一匹配，歧义或未知拒绝）。`manifest.search_engines[].discovery` 只在该搜索源为单类别时覆盖该能力的 `description` / `aliases`，不进入源目录说明或源路由 `aliases`；多类别时忽略，不覆盖各类别独立元数据。
- `capabilities(ctx)` 返回项的 `category`、`requiresQuery`、`description`、`aliases`、`examples` 作为类别与能力说明/示例/发现别名；能力未提供 `description` 时回退到类别定义说明。`aliases` 仅用于本地能力目录发现，不参与类别路由；公开展示/说明文本每项或单条示例最多 500 字，`examples` 最多保留 10 条。
- fetch provider 入口可声明 `description`、`aliases` 与可选的 `capabilities: { name, description?, aliases?, examples? }[]`（`capabilities` 可省略，省略时为 `[]`；`description`、`aliases`、`examples` 均可选；`description` 缺省回退 `manifest.description`）。loader 校验并拒绝旧的非空字符串数组；内部 `FetchChannel.capabilities` 仍为字符串数组。本地通用抓取 `sourceId` 为 `builtin:web`，提供 `html` / `text` / `pdf` / `binary` 能力（见 `src/fetch/capabilities.ts`）；已启用的原生商业抓取源以 `native:tavily` / `native:firecrawl` 出现在抓取目录（禁用原生源隐藏，缺凭据或配额耗尽/冷却时 `available: false`）。普通 URL 优先平台插件匹配，未匹配时依次尝试原生商业抓取源并由内置 Web 兜底；显式 native 优先，显式 `builtin:web` / `web@` 直达内置 Web。详见[使用指南](usage.md)。
- 输出项为 `{ tool, sourceId, displayName, description?, available, capability }`：`search` 的 `capability` 为 `{ category, requiresQuery, description?, aliases?, examples? }`，结果中的 `sourceId` 可直接用于 `search` 的 `engines`、`capability.category` 可直接用于 `categories`；`fetch` 的 `capability` 为 `{ name, description?, aliases?, examples? }`。loader 会在加载时与查询输出前对公开说明/示例/展示文本、能力 `aliases` 及 fetch `capability.name` 脱敏，但 `sourceId`、搜索 `category` 及搜索源路由 `aliases` 等标识/路由字段原样保留、不被脱敏覆盖；未提供说明或示例时对应字段省略；`query` 原文不回显在文本或结构化结果中。
- MCP 标准 `tools/list` 是客户端发现网关自身工具定义的协议方法，`search_capabilities` 是通过 `tools/call` 调用的网关工具，返回搜索源/类别、抓取与对象能力目录。完整参数、匹配和输出契约见 [网关协议](gateway-protocol.md) 6.3。

**执行与源状态**：新搜索的候选、融合和当次用量观测只来自本次请求、显式配置、能力、外部输入与本次执行条件。网关在 `<root>/data/search-results.sqlite` 保存 7 天分页快照；显式传 `page` 且 `query` 为搜索 ID 时读取，不再次调用插件；不传 `page` 仍执行新搜索。源级配额用量、轮换游标以及明确耗尽/限流等待由网关 `SourceState` 按逐源配额和官方默认策略管理，默认持久化于 `<root>/data/source-state.sqlite`（跨进程事务），`source_state.persistent: false` 时使用宿主内存；插件本身不读取或修改该状态，由网关按策略调度或临时跳过。配置、默认值与分发见[使用指南](usage.md)。插件可显式使用隔离的 `ctx.cache` / 文件 / `ctx.index`。

**可选 `billing`**：成功与失败结果都可带 `billing`；源可不报告，缺失不等于零，显式零保留。`upstreamCalls` 为非负整数；`usage[]` 的 `unit` 非空、`amount` 有限且非负；`cost` 的 `currency` 非空、`amount` 有限且非负、`estimated` 必填布尔。非法字段/项由网关丢弃并记录诊断，不丢弃合法候选；旧字段（`calls` / `billedCalls` / `estimatedCostUsd` / `billingKnown` 等）不解释为已知用量。汇总只按相同单位、相同币种与相同实报/估算口径进行，部分已知时标明覆盖范围；当次观测汇总不跨请求累计，源配额用量另由网关按显式策略记录（见 [网关协议](gateway-protocol.md) 6.1）。

**错误分类**：适配器只提取事实（类别证据、合法状态码、脱敏有界上游码、明确重试提示、`networkStage`、取消/期限事实）；网关用 `normalizeSourceError` 归一化一次。插件自报 `invalid_request` 视为 `invalid_response`，不得冒充调用者参数错误。标准类别与公开码：`invalid_request`→`SEARCH_INVALID`；`authentication` / `permission_denied`→`SEARCH_AUTH_REQUIRED`；`timeout`→`SEARCH_TIMEOUT`；`cancelled` 保持内部取消终态（不映射公开码）；`rate_limited` / `quota_exhausted` / `network` / `unsupported` / `unavailable` / `protocol_error` / `invalid_response` / `unknown`→`SEARCH_UPSTREAM`。本地终态优先（取消优先于期限，期限后迟到成功不覆盖），其次明确类别证据，再按 HTTP 状态兜底；HTTP 200 不覆盖业务失败，400/422 不自动归宿主调用者非法，402 单独不推断额度耗尽。完整表见 [网关协议](gateway-protocol.md) 6.2。

MCP 对外交付失败为工具结果 `isError: true`，文本首段 `[公开码]` 并含标准类别与可行动提示，非 MCP 协议级错误；不透出原始响应体、凭据、路径或堆栈（官方参考：[MCP 工具结果](https://modelcontextprotocol.io/specification/2025-11-25/server/tools)）。

成功返回的 `results` 必须是 `SearchCandidate[]`，可另带可选的 `display`：

- 公共候选只包含上列七个字段：`ref` / `text` / `key` / `version` / `score` / `range` / `ranges`；`range` 与 `ranges` 互斥。
- 网关校验每个候选 `ref`：按首个 `@` 解析，`web@` 必须是合法 http/https URL，`file@` 必须是 64 位小写十六进制 SHA256，其余前缀必须是已加载的对象插件且地址不能含 NUL；`key` / `version` 非空；`ranges` 有序、不重叠、不越界。
- 只按 `SearchCandidate` 读取成功结果，不双读旧网页数据项（`url` / `title` / `content` / `engine`）；展示信息只能放 `display.items`，按 `results` 原始下标对齐（与 `ref` 无关），仅用于渲染，不参与身份、去重、排序或 `engine_boost`；缺失不伪造，非法展示值会被降级或丢弃。
- `display` 还可带 `answers` / `corrections` / `suggestions` / `infoboxes` 等返回级展示字段。

所有 `runtime.kind`（包括反图）统一使用 `search(query, options, ctx)`，没有 `routing()` 或
`runtime.plan()`。反图源的 `query` 是图片 URL 或 `file@...` 引用。仅当本次输入为 `file@...`，或以 `image_path`
提供本地图片（网关转为 `file@...`）时，反图 `runtime.search` 才获得当次只读 `ctx.files` 视图
（`get` / `openReadStream`），仅授权本次查询引用；输入为图片 URL 时不建立额外文件授权（未声明 `"files"` 时字段缺省）。
声明 `"files"` 时始终获得完整文件服务，规则见 3.8。

外部入口只声明 `requiresV2`（限 `secret:<name>` 或
`config:extensions.<manifest id>.config.<path>`）与 `enabledPathV2`（指向
`extensions.<manifest id>.config.<path>`）；loader 加载时归一化为内部 `requires` / `enabledPath`。
第三方搜索插件的配置、密钥与后端只使用 `pluginConfig` / `pluginSecrets` / `pluginBackends`；
`runtime.search` 实际调用按 manifest `services` 与可用性另获得 3.6–3.8 的服务句柄
（`cache` / `index` / `http` / `fetch` / `browser` / `files` / `mcp`），元数据钩子不注入任何服务；
`ctx.config` / `ctx.secrets` 为空对象，`ctx.logger` 可选；三入口错误与搜索日志均按本插件私有密钥脱敏，业务成功数据按原样交付。

第三方 `fetch` 实际调用获得插件私有字段、只读 `ctx.signal` 与按声明可用的服务句柄，不提供 `logger`。
`ctx.signal` 在调用方取消或整次 `fetch.timeout_ms` 预算耗尽时中止，插件应把它传给自身请求或后端。
`enabled` / `available` 等元数据钩子只接收私有字段，不注入任何服务或 `signal`。详见[抓取 Provider 契约](fetch-plugin-contract.md)。

### 3.4 业务对象读取（resolve）

入口可选命名导出：

```ts
interface ObjectPluginContext {
  pluginConfig?: Readonly<Record<string, unknown>>;
  pluginSecrets?: Record<string, string>;
  pluginBackends?: PluginBackends;
  /** 3.6–3.8：仅当 manifest.services 声明对应服务且可用时注入。 */
  cache?: PluginCache;
  index?: PluginIndex;
  http?: PluginHttp;
  fetch?: PluginFetch;
  browser?: PluginBrowser;
  files?: PluginFiles;
}

interface ObjectResult {
  type: string;
  data: unknown;
  version?: string;
  links?: Record<string, { ref: string; version?: string; text?: string }>;
}

type ObjectResolveFunction = (
  address: string,
  options: { version?: string; signal: AbortSignal },
  ctx: ObjectPluginContext,
) => Promise<ObjectResult> | ObjectResult;
```

- manifest `objects` 非空时，loader 读取入口命名导出 `resolve`（`provides: []` 也可只声明对象）；缺少 `resolve` 时只记录该插件的加载错误，不影响其它插件。
- `address` 是 `ref` 中第一个 `@` 之后的原样内容，不做解码、大小写转换或 URL 规范化；`ctx` 只含插件自身的 `pluginConfig` / `pluginSecrets` / `pluginBackends`，以及 manifest 声明且可用的服务句柄（3.6–3.8），不提供宿主 `config` / `secrets` / `logger`。
- 返回的 `type` 必须非空且已在该插件 `manifest.objects` 中声明；`data` 必须存在（自有属性且不为 `undefined`）；`version` 可选，若提供必须是非空字符串，且请求指定了 `version` 时必须与其一致，否则 `OBJECT_VERSION_MISMATCH`。
- `resolve` 抛错即失败；失败不转交给 URL 抓取或其它插件，网关不猜测 `address` 类型。插件异常对象带非空字符串 `code` 时，网关去除首尾空白后作为失败 `code` 透传（建议使用 `OBJECT_*` 形式的大写稳定标识，如 `OBJECT_DENIED` / `OBJECT_DISABLED`）；否则使用 `OBJECT_RESOLVE_FAILED`。网关补齐原始 `ref`。
- 通过顶层 `links` 返回可继续读取的关联对象。类型 `collection` 的 `data.items` 必须是引用记录数组，记录与 `links` 的值使用相同格式。用 `links.next` / `links.prev` 指向相邻页，边界处省略对应关系。网关校验引用，不自动遍历。
- 只有实现范围约束的搜索插件才应声明 `searchable: true`。收到 `options.scope` 时，插件必须将查询限制在指定对象内；无法满足时返回失败。插件自行决定如何将引用的地址转换为上游参数。
- `options.signal` 同时响应调用方取消与 `fetch.timeout_ms` 总期限。调用方取消返回 `OBJECT_ABORTED`，网关等待第三方对象超时返回 `OBJECT_TIMEOUT`。插件自行抛出的超时或中止错误按插件异常处理。第三方插件 `address` 不能包含 NUL（`\u0000`），否则返回 `OBJECT_INVALID_REF`。

### 3.5 一致性规则

- manifest `services` 可选，元素限 `ExtensionService`；不改变 `provides` 与导出要求；服务句柄仅在 `runtime.search` / `fetch.fetch` / 对象 `resolve` 实际调用按 3.6–3.8 注入。
- manifest `fetch_channels` 是静态身份与归属。
- 运行时 `FetchChannel` 是实现形态、能力、探测、释放。
- manifest 不复制通道 `kind` / `capabilities`；入口 `FetchProvider` 的可选 `capabilities` 是本地能力目录说明对象数组，内部 `FetchChannel.capabilities` 仍为字符串数组。
- entry 导出 `channels` 时，id 集合应与 manifest `fetch_channels` 一致（规范约束；当前 loader 不读取或校验 entry 的 `channels`）。
- entry 不导出 `channels` 时，manifest 仅作目录元数据。
- `manifest.search_engines` 可选，用于本地展示与能力目录元数据：按 `id` 匹配入口 `engine` 补展示名与 `description`（缺省回退入口/扩展说明）；运行时仍以入口导出的 `engine` 为准，不因此访问上游或调用 `tools/list`。
- `manifest.search_engines[].discovery` 可选，仅补充单类别能力的展示/发现：仅当该源全部能力归属同一规范化类别时覆盖该能力的 `description` / `aliases`；多类别或非法能力项时原样忽略，不覆盖各类别独立语义，也不改变 `engine.aliases`、选源与类别路由。
- 入口 `engine` 必填 `id` / `group` / `name` / `runtime.search` / `capabilities`，`id` 必须为 `${group}:${name}`。
- 扩展根目录 `data/extensions` 不存在按无扩展正常处理；宿主加载器整体异常使首次 MCP 会话初始化失败（HTTP 500，可重试）与 CLI engines/categories 明确失败；单个坏包只记录该插件加载错误并隔离，不影响其它插件。
- `FetchProvider` 的 provider 身份统一为 `id`（等于 `manifest.id`）；`FetchCapability.name` 仍为必填能力名。
- 抓取服务在通用缓存前选源：普通 URL 优先平台插件匹配，显式插件来源沿用旧规则，插件执行失败仅回退到剩余匹配插件，`enabled` / `match` 抛错中止选源；没有平台插件接管时按 `fetch.distribution` 依次尝试启用的原生商业抓取源 `native:tavily` / `native:firecrawl`，最后由内置 Web 兜底；显式 native 优先，显式 `builtin:web`、`web@` 与 `ctx.fetch.page` 直达内置 Web。详见[使用指南](usage.md)与[抓取插件契约](fetch-plugin-contract.md#普通-url-的选源与回退)。
- manifest `objects` 只作对象声明；非空时 `id` 不能为 `web` / `file`、`type` 唯一，入口需导出 `resolve`；`schema` 仅随声明保留，未进入 Catalog/CLI 展示。
- `resolve` 返回的 `type` 必须属于 `manifest.objects`；网关不按 `schema` 校验 `data`，失败不回退；插件自定义错误码透传规则见 3.4。
- 搜索结果只认 `SearchCandidate`；`display` 仅展示、按 `results` 原始下标对齐，不参与身份或排序。
- platform 优先级：
  1. entry `FetchProvider.platform`
  2. manifest `fetch_channels[0].id` 前缀
  3. `manifest.id`
- 同一扩展内多个不同 platform 前缀的冲突校验为规范约束；当前 loader 按上方优先级取一个，不额外报错。

### 3.6 服务授权、作用域与持久缓存（`ctx.cache`）

#### 授权、注入与作用域

- **授权**：manifest `services` 可选，元素只能是 `ExtensionService`；省略或 `[]` 表示不使用，重复项与未知项在解析阶段拒绝。`services` 只控制运行期基础设施授权，不改变 `provides`、入口导出要求或安装/`setup` 流程。

**调用已配置的 MCP 工具**

插件声明 `services: ["mcp"]`，管理员在 `gateway.yaml` 的 `extensions.<插件 id>.mcp_sources` 列出允许调用的 `search.sources` 实例键，例如 `[vendor]`。省略列表时不允许调用任何来源。插件不能替换该实例绑定的工具、传输地址或启动命令。

```ts
const result = await ctx.mcp.call("vendor", { query, limit: 5 });
```

参数按上游工具的原生契约传入。适配器先检查 `result.isError`，再从 `result.structuredContent` 或 `result.content` 提取业务数据并转换为正式候选或对象。工具级错误保留在结果中；来源被拒绝、超时、取消和传输失败会抛错。句柄仅在本次插件调用内有效。直接通过通用 MCP 搜索源调用时仍采用配置中的 `input` / `output` 字段映射。

- **仅三入口实际调用注入**：服务句柄只传给 `runtime.search`、`fetch` 的 `fetch` 调用与对象 `resolve` 的 `ctx`。`capabilities` / `enabled` / `available` / `timeoutMs`、fetch 的 `enabled` / `available`、`match`、`setup` 都不注入任何服务；未声明或未满足可用性时字段缺省，不阻止插件加载或其它服务、对象与抓取/搜索功能。
- **互相独立**：各服务按各自条件注入，包含 `gateway.yaml` 与运行环境条件；例如 `plugin_cache` 关闭不会影响 `ctx.http` / `ctx.fetch` / `ctx.files`，`plugin_index` 关闭也不影响缓存或网络服务。
- **句柄生命周期**：服务句柄仅在当次实际调用有效，不得跨调用保存。句柄受当前调用生命周期与运行期关闭约束，共享 `remember` 加载内的继承规则见 3.8 末节。

| 服务 | 字段 | 实际调用注入条件 | 细节 |
| --- | --- | --- | --- |
| MCP 调用 | `ctx.mcp` | manifest 声明 `"mcp"`；可调用来源限本插件 `mcp_sources` | 本文 3.6 |
| 持久缓存 | `ctx.cache` | manifest 声明 `"cache"`；`plugin_cache.enabled`（默认 `true`）；运行环境支持内置 `node:sqlite` | 本文 3.6 |
| 向量索引 | `ctx.index` | manifest 声明 `"index"`；`plugin_index.enabled`（默认 `false`）；embedding 已启用且启动探针成功；`node:sqlite` 与 `sqlite-vec` 均可用 | 本文 3.7 |
| 基础 HTTP | `ctx.http` | manifest 声明 `"http"`；沿用现有 `fetch` 配置 | 本文 3.8 |
| 通用抓取 | `ctx.fetch` | manifest 声明 `"fetch"`；沿用现有 `fetch` / `browser` 配置 | 本文 3.8 |
| 浏览器渲染 | `ctx.browser` | manifest 声明 `"browser"` 且 `browser.enabled` 开启（已装配浏览器池）；启动/渲染失败属调用错误 | 本文 3.8 |
| 网络文件 | `ctx.files` | manifest 声明 `"files"`；沿用现有 fetch 产物存储与限额/GC 配置。反图请求的临时只读 `ctx.files` 不受此声明限制 | 本文 3.8 |

**持久作用域与 `storage_account`**

- 持久缓存、向量索引与文件授权/元数据共用同一宿主作用域，按 `manifest.id` + 账户隔离；每个插件只访问自己的作用域，不能读取其它插件或其它账户的数据。
- `gateway.yaml → extensions.<manifest id>.storage_account` 是宿主显式配置的可选稳定非敏感账户别名：1–256 字符，禁止空白与 NUL，只允许写在 manifest id 项上（不能放在 engineId 项上）。
- 提供该别名时，作用域按 `manifest.id + storage_account` 隔离；配置/密钥内容不参与，因此密钥轮换仍复用同一缓存、索引与文件授权，更换账户身份时必须更换别名。
- 省略该别名时，作用域按 `manifest.id` + 生效私有配置（含 `config_schema` 默认值）与解析后私有密钥的规范化指纹隔离；落库只保存摘要，不写入明文配置或密钥。
- `storage_account` 独立于 `.config`、`secret` 与 `engine.account`，不写入 `pluginConfig`，不是密钥或登录态存储。插件私有后端管理的业务用户无法被宿主识别，多账户插件仍必须把业务用户维度纳入缓存 key、索引身份或文件引用使用范围。

#### `ctx.cache`（持久缓存）

```ts
interface PluginCache {
  get(key: string): Promise<unknown | undefined>;     // 未命中 undefined
  set(key: string, value: unknown, ttlMs: number): Promise<void>;
  delete(key: string): Promise<void>;
  remember(
    key: string,
    ttlMs: number,
    loader: (sharedSignal: AbortSignal) => unknown | Promise<unknown>,
  ): Promise<unknown>;
}
```

所有方法均异步（返回 `Promise`）；TypeScript 精确签名以源码类型为准。未实际使用缓存不打开缓存库。

**存储**

- 数据写入 `data/plugin-cache.sqlite`，跨会话与重启可用。
- 顶层 `gateway.yaml` 配置 `plugin_cache.enabled`（默认 `true`）、`max_bytes`（默认 `67108864`）、`max_entries`（默认 `10000`）；全库按 JSON UTF-8 字节数与条数做 LRU 淘汰。
- 运行期使用 Node 内置 `node:sqlite` 且需支持 `StatementSync.iterate`。安装器会探测 SQLite 支持，建议使用 Node.js 22.13 或更新的 LTS，详见[运行环境](usage.md#运行环境)。
- 同一 SQLite 文件可被多个网关进程打开：进程间只共享已提交数据，不做在途任务合并、取消或失效协调；短事务冲突会短暂等待，仍失败时按存储错误拒绝。

**操作与值**

| 项目 | 约束 |
| --- | --- |
| `key` | 必须非空、不含 NUL、为合法 Unicode，且 UTF-8 编码后不超过 4096 字节；非法参数拒绝执行。 |
| `ttlMs` | 必须为正安全整数，且到期时间 `now + ttlMs` 也须为安全整数；非法参数拒绝执行。 |
| TTL | 从实际写入时起算（`remember` 在 `loader` 成功返回并校验后写入）。过期条目按未命中处理（读取时惰性删除，写入前与周期清理也会清除），且不取消在途任务。 |
| 可缓存值 | 仅接受严格 JSON：`null`、字符串、布尔、有限数（`-0` 按 JSON 序列化为 `0`）、稠密数组与普通数据对象（原型为 `Object.prototype` 或 `null`）；拒绝循环、访问器、代理、类实例、稀疏或带额外属性的数组、不可枚举或 symbol 键，以及 `undefined` / 函数 / BigInt / 非有限数等。 |
| 返回值 | `get` 未命中返回 `undefined`；`get` 与 `remember` 返回独立反序列化的 JSON 副本，修改返回值不影响缓存或其他等待者。 |

**`remember` 与取消**

- `loader(sharedSignal)` 返回 JSON 值或其 Promise；同一网关运行期内同作用域同键的冷加载共用第一次 `loader` 与 TTL。
- 每个等待者都有自己的请求期限。取消或超时只结束该等待者；最后一个等待者退出时才中止共享加载。`loader` 必须使用 `sharedSignal`，而非首个请求的 `signal`。
- `loader` 可以通过本次的 `ctx.cache` 访问其它键；首个请求结束后，只要仍有等待者，加载中的嵌套操作仍按共享任务的生命周期执行。`loader` 内调用其它服务句柄也默认跟随共享任务生命周期（见 3.8 末节）。父任务结束时撤销其未完成的嵌套等待；有独立等待者的子任务继续执行。
- 同一运行期内，显式 `set` / `delete` 成功或运行期关闭也会中止旧任务。写入和删除在 SQLite 提交前复核期限，操作已失效则回滚。写入或删除失败不改动旧值，也不取消其他请求的在途任务。
- 不允许同键递归或多个加载任务循环等待。普通并发分支仍能共享同键任务。`loader` 内注册的异步回调若由外部上下文触发，可能丢失请求/加载上下文；回调之后还要调用缓存或其它服务时，应在注册时用 Node.js 的 `AsyncResource.bind(callback)` 保留上下文，或让回调只负责通知并回到 loader 的异步链继续。直接脱离上下文的句柄操作会抛 `CacheError` 或按失效处理。
- 失败、取消、`loader` 抛错/拒绝或返回不可序列化值均不写入缓存；`loader` 返回业务错误对象仍属普通 JSON 会被缓存，不想缓存须抛错。

**错误语义**

- `AbortError`：调用取消或句柄失效（调用结束、父 `signal` 中止）、等待者取消，以及成功显式 `set` / `delete` 或运行期关闭导致任务取消时未完成的 `remember`。
- `CacheError`：参数非法、序列化/存储失败、循环等待、脱离所属请求上下文的句柄操作、运行期关闭后的缓存操作（含旧句柄与新绑定）。
- `loader` 抛出的异常按原异常传播，不包装为缓存错误。

**边界**：插件缓存内容与失效时机由插件自行决定。网关的分页快照独立存储，不自动写入插件缓存或向量索引。

### 3.7 向量索引（`ctx.index`）

**可用性**：manifest 的 `services` 含 `"index"`，且 `gateway.yaml` 已开启 `plugin_index.enabled`（默认关闭）与 `embedding.enabled`。宿主复用当次语义重排的客户端与启动探针，按实测维度在内存库验证 `node:sqlite` 和 `sqlite-vec`（0.1.9 支持 1–8192 维）。条件不满足时 `ctx.index` 缺省，不影响其它服务与搜索。

```ts
interface PluginIndex {
  put(candidate: SearchCandidate): Promise<void>;
  search(query: string, limit: number): Promise<IndexHit[]>;
  delete(identity: string): Promise<void>;
}

interface IndexHit {
  ref: string;
  key?: string;
  version?: string;
  text: string;
  range: LineRange;
  similarity: number;
}
```

- **存储**：`data/plugin-index.sqlite`，按 3.6 作用域隔离、跨会话/重启持久，仅显式调用时按需打开。向量按内容指纹去重，命名空间隔离 provider/模型/端点/维度/前缀/截断上限/分段规则版本；模型或配置变化时，旧分段仅在下一次显式 `search` 用已存正文重建，不在启动或后台重建。插件索引不自动写入搜索结果或召回历史语料，MCP 不变。
- **`put(candidate)`**：沿用 `SearchCandidate` 校验与引用规则，入库字符串必须为良构 Unicode 且不含 NUL。以 `key ?? ref` 为身份，整体替换该身份的全部分段与 `ref/key/version` 元数据。向量生成后事务提交，成功即可检索；失败或取消不改变已提交数据，迟到的旧提交不能覆盖更新或恢复已删除的内容。同作用域同内容分段复用向量。
- **分段与空分段**：无 `range` / `ranges` 时按 `\n` 逐行切分（跳过空行与纯空白行，原始 0 基闭区间，保留段内 CRLF）；`range` 将 `text` 原样作单段并采用给定原始范围（不重切片）；`ranges` 按原始行范围切片并跳过空白段。没有任何非空白分段（空 `text`、全空白、`ranges: []` 或切片全空白）时 `put` 仍成功，把该身份整体替换为空（清空旧正文与向量、不调用 embedding），之后查不到该身份。
- **`search(query, limit)`**：`query` 去除首尾空白后非空、不含 NUL 且为良构 Unicode；`limit` 须为 1–1000 的整数，否则抛 `IndexError`。返回最多 `limit` 条按相似度排序的 `IndexHit`：保留 `ref`、可选 `key`/`version`、分段 `text`、原始 `range` 与余弦 `similarity`，不含 `score`/指纹。命中可直接作为 `SearchCandidate` 返回（宿主按候选结构校验会剥掉额外的 `similarity` 字段，来源分缺省）；需保留来源语义分时显式解构 `similarity` 并设 `score: similarity`。显式 `search` 先按需重建当前命名空间缺失的向量，再生成查询向量并检索。
- **`delete(identity)`**：`identity` 非空、不含 NUL 且为良构 Unicode；按精确身份（`key ?? ref`）删除正文与向量并推进代次阻止迟到写入；不存在为空操作，不影响其它作用域。
- **错误与关闭**：校验/embedding/存储/提交失效统一为脱敏 `IndexError`（不回显上游详情）；调用取消或进行中关闭以 `AbortError` 中止，关闭后新调用抛 `IndexError`。句柄生命周期见 3.8。

### 3.8 网络与文件服务（`ctx.http` / `ctx.fetch` / `ctx.browser` / `ctx.files`）与生命周期

网络服务 `ctx.http` / `ctx.fetch.page` / `ctx.browser.render` / `ctx.files.download` 共用请求选项（`extract` 无选项，沿用当前生命周期）：

```ts
interface PluginRequestOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}
```

`timeoutMs` 须为正安全整数且只能缩短宿主 `fetch.timeout_ms`（缺省使用它）；`signal` 与当前调用生命周期合并。

**网络访问限制**：

- 仅允许 HTTP/HTTPS，拒绝 URL 内嵌凭据；按 `fetch.block_private_ips` 和 `fetch.private_ip_exempt_cidrs` 逐跳检查私网。HTTP、下载和通用直连抓取最多跟随 5 次重定向。
- `ctx.http` 和 `files.download` 跨源重定向只保留安全协商头，不带凭据、Cookie、自定义头与请求体；301/302 的 POST 与 303 的非 GET/HEAD 改为 GET，307/308 保持方法，同源且方法不变时保留可重放的请求体。
- 请求期限覆盖 DNS、重定向、调用与读体，不重置；取消/超时按接口稳定错误返回。

**`ctx.http`**

```ts
interface PluginHttpOptions extends PluginRequestOptions {
  method?: string;
  headers?: HeadersInit;
  body?: BodyInit;
}

interface PluginHttp {
  request(url: string, options?: PluginHttpOptions): Promise<Response>;
}
```

- 只接受受控选项（忽略额外 `RequestInit` 字段）；拒绝危险头（`Host`、`Content-Length`、`Connection`、`Transfer-Encoding`、`Proxy-Authorization` 等）与禁止方法，GET/HEAD 无请求体；默认 GET 与宿主 User-Agent。
- 响应体按 `fetch.max_bytes` 有界读完后再构造标准 `Response`，保留状态码/状态文本/头/`url`/`redirected` 及非 2xx、HEAD、204/205/304 语义；超限 `FETCH_TOO_LARGE`。选项/头非法为 `HTTP_INVALID_OPTIONS` / `HTTP_INVALID_HEADER`，其余失败沿用脱敏 `FETCH_*`。
- 重定向需保留请求体时，一次性 `ReadableStream` 请求体不会重放：返回 `FETCH_NETWORK` 并取消重定向响应体，不发送下一跳；跨域或方法改写丢弃请求体时不重放。

**`ctx.fetch`（通用抓取与正文提取）**

```ts
type PluginPageRenderMode = "auto" | "always" | "never";

interface PluginFetch {
  page(
    url: string,
    options?: PluginRequestOptions & {
      render?: PluginPageRenderMode;
      maxChars?: number;
    },
  ): Promise<string>;
  extract(html: string, baseUrl?: string): Promise<string>;
}
```

- `page`：走内置通用 Web 直接抓取并显式跳过插件分发与原生商业抓取（不递归进入 fetch 插件），不调用 FlareSolverr，不自动写缓存；沿用上述安全/大小限制，将 HTML 转 Markdown、文本/JSON/PDF 提取为文本，无法提取正文的二进制返回提示使用 `ctx.files.download` 的文本。
- `render`：默认 `"auto"`（正文疑似 JS 空壳且本地浏览器可用时回退渲染），`"always"` 对 HTML 尝试渲染，`"never"` 仅用直连结果。渲染失败时可保留直连正文，无正文则报 `FETCH_RENDER_FAIL`。`maxChars` 覆盖输出上限（缺省 `fetch.max_output_chars`，上限 200000）。
- `extract(html, baseUrl?)`：本地提取，不访问网络。输入受 `fetch.max_bytes` 限制；`baseUrl` 解析相对链接并剥离凭据，不落盘 `data:` 图片。

**`ctx.browser`（隔离浏览器渲染）**

```ts
interface PluginBrowser {
  render(url: string, options?: PluginRequestOptions): Promise<string>;
}
```

- 声明 `"browser"` 且启用本地浏览器池后注入。浏览器未安装、启动失败或渲染失败属于调用错误，字段仍存在。
- 每次使用独立浏览器上下文，仅返回渲染后的 HTML（最多 `fetch.max_bytes`），结束时关闭上下文。插件渲染隔离 Cookie 和站点存储，阻止 Service Worker 与 WebSocket；排队、导航和 DOM 读取还受 `browser.timeout_ms` 限制。

**`ctx.files`（网络文件）**

```ts
interface PluginFile {
  ref: string;              // file@<64 位小写十六进制 sha256>
  name: string;
  contentType: string;
  size: number;
  url?: string;             // 仅 fetch.files_route 开启时提供
}

interface PluginFileReader {
  get(ref: string): PluginFile | undefined;
  openReadStream(ref: string): Readable | undefined;
}

interface PluginFiles extends PluginFileReader {
  put(
    bytes: Uint8Array,
    metadata: { name?: string; contentType: string },
  ): Promise<PluginFile>;
  download(
    url: string,
    options?: PluginRequestOptions & { name?: string; headers?: HeadersInit },
  ): Promise<PluginFile>;
}
```

- 存储与写入：`put` 校验非空字节和合法 MIME 类型，清洗并限制文件名长度。`download` 仅 GET，接受最终 2xx，缺少类型时使用 `application/octet-stream`。两者都按 `fetch.max_download_bytes` 限制字节数。文件按 SHA256 物理去重，元数据按 3.6 的作用域记录，不暴露本地路径或来源 URL。
- 授权：跨重启保留，从该作用域最近一次成功 `put` / `download` 开始计算 `fetch.download_ttl_ms`，到期即失效。其他账户写入相同内容不会延长该授权。物理文件和侧车由 `FetchStore` 统一按 TTL 和容量清理。
- 读取：`get` / `openReadStream` 同步返回；非法引用、未授权、过期、跨作用域或句柄失效时为 `undefined`；读取流在取消或底层错误时销毁并返回脱敏错误。

**下载地址**：`fetch.files_route=true` 时，`url` 指向现有的 `/files/<sha256>` 路由。该路由不校验插件账户或 MCP Bearer，持有链接即可下载，直到物理文件被清理。关闭该路由时省略 `url`。

**反图临时只读文件视图**：`gateway.reverse_image` 的 `runtime.search` 仅在输入为 `file@...`，或以 `image_path` 提供本地图片（网关转为 `file@...`）时获得当次只读 `ctx.files` 视图（`get` / `openReadStream`，仅授权本次查询引用，无 `put` / `download`）；图片 URL 输入不建立额外文件授权（未声明 `"files"` 时 `ctx.files` 缺省）。声明 `"files"` 时始终获得完整 `PluginFiles`；存在临时引用时先匹配它，其余读自身持久作用域。临时只读授权受当次请求生命周期约束，不随 `ctx.cache.remember` 共享加载延长，调用结束即失效。

**生命周期、共享加载与关闭**

- 句柄按当次 `runtime.search` / `fetch.fetch` / `resolve` 调用绑定，不得跨调用保存；调用返回、失败或取消后失效。取消后异步操作以 `AbortError` 拒绝，同步 `get` / `openReadStream` 返回 `undefined`，已打开流销毁。
- `ctx.cache.remember` 共享 `loader` 内调用其它服务（及嵌套缓存）默认跟随共享任务，而非首个等待者：单个等待者取消/超时不误伤其它请求；全部等待者退出、成功对同键 `set`/`delete`、loader 完成/失败或运行期关闭时结束。`loader` 自身异步逻辑仍用 `sharedSignal`；服务选项 `signal` 与当前生命周期合并；反图临时授权不随之延长。
- 普通调用受本次请求生命周期与运行期关闭约束。`services.close()` 中止进行中操作并使旧句柄失效；关闭后缓存抛 `CacheError`，索引抛 `IndexError`，其它网络/文件服务以 `AbortError` 拒绝，旧/新句柄均不可用。

---

## 4. Catalog 接口

### 4.1 组合原则

```text
manifest                     唯一事实来源
ExtensionIdentity            manifest 中身份字段的规范化视图
ExtensionBackend             manifest 中的 backend 声明
ExtensionFetchChannel        manifest 中的 fetch channel 声明
ExtensionSearchEngine        manifest 中的 search engine 声明

ExtensionStatus              identity + path + 状态
BackendStatus                spec + 安装状态
FetchChannelStatus           spec + 派生 platform/channel + 状态
SearchEngineStatus           spec + 派生 group
CLI JSON                     展示层扁平投影，不是数据模型
```

### 4.2 ExtensionIdentity

```ts
interface ExtensionIdentity extends Described {
  /** manifest.id；安装目录名。 */
  id: string;

  /** manifest.name；展示名。 */
  name: string;

  /** manifest.version。 */
  version: string;

  /** manifest.provides。 */
  provides: ExtensionProvide[];

  /** 入口文件名。 */
  entry: string;

  /** manifest.config_schema 的规范化命名。 */
  configSchema?: Record<string, unknown>;
}
```

### 4.3 Catalog

```ts
interface ExtensionCatalog {
  /** 已安装扩展的 identity + 状态。 */
  extensions: ExtensionStatus[];

  /** 所有扩展的 backend 扁平视图。 */
  backends: BackendStatus[];

  /** 所有扩展的 fetch channel 扁平视图。 */
  channels: FetchChannelStatus[];

  /** 所有扩展的 search engine 扁平视图。 */
  search_engines: SearchEngineStatus[];
}
```

### 4.4 ExtensionStatus

```ts
interface ExtensionStatus {
  /** 规范化身份；id/name/version/description/provides/entry 的唯一来源。 */
  identity: ExtensionIdentity;

  /** 安装目录绝对路径。 */
  path: string;

  /** 该扩展声明的 backend 及其状态。 */
  backends: BackendStatus[];

  /** 该扩展声明的 fetch channel 及其状态。 */
  fetch_channels: FetchChannelStatus[];

  /** 该扩展声明的 search engine。 */
  search_engines: SearchEngineStatus[];

  /** 单个扩展目录损坏时的错误；只影响该条。 */
  error?: string;
}
```

### 4.5 BackendStatus

```ts
interface BackendStatus {
  /** manifest 中的 backend 声明；id/name/description/aliases 的唯一来源。 */
  spec: ExtensionBackend;

  /** 由 backends.json 的 installed 或后端目录存在推导。 */
  installed: boolean;

  /** 由 backends.json 的 enabled 推导；缺失时为 false。 */
  enabled: boolean;

  /** 插件写入的后端版本；可缺省。 */
  version?: string;

  /** 插件写入的后端安装路径；可缺省。 */
  path?: string;
}
```

### 4.6 FetchChannelStatus

```ts
interface FetchChannelStatus {
  /** manifest 中的 fetch channel 声明；id/name/description/backends/aliases 的唯一来源。 */
  spec: ExtensionFetchChannel;

  /** 从 spec.id 前缀派生。 */
  platform: string;

  /** 从 spec.id 后缀派生。 */
  channel: string;

  /** 所属扩展的 manifest.id。 */
  extension_id: string;

  /** 该 channel 拥有的 backend id；无后端时为空数组。 */
  backend_ids: string[];

  /** 所有 backend 已安装；无 backend 时为 true。 */
  installed: boolean;

  /** 所有 backend enabled；无 backend 时为 true。 */
  enabled: boolean;

  /** backend_ids 中的第一个后端状态；无 backend 时可缺省。 */
  primary_backend?: BackendStatus;
}
```

### 4.7 SearchEngineStatus

```ts
interface SearchEngineStatus {
  /** manifest 中的 search engine 声明；id/name/description 的唯一来源。 */
  spec: ExtensionSearchEngine;

  /** 从 spec.id 前缀派生。 */
  group: string;

  /** 所属扩展的 manifest.id。 */
  extension_id: string;
}
```

### 4.8 状态语义

- `BackendStatus.installed`：`backends.json.installed === true` 或后端目录存在。
- `BackendStatus.enabled`：`backends.json.enabled === true`；缺失时 `false`。
- `FetchChannelStatus.installed`：所有 `backend_ids` 已安装；无 backend 时为 `true`。
- `FetchChannelStatus.enabled`：所有 `backend_ids` enabled；无 backend 时为 `true`。
- `primary_backend`：`backend_ids` 中的第一个；无 backend 时缺省。
- catalog 不执行扩展代码。
- catalog 不持久化；每次从磁盘读取。
- 当前 `ExtensionCatalog` / `ExtensionStatus` 模型不包含 `objects` 声明或 schema；对象声明只在 manifest 与运行时 `ObjectPlugin.objects` 中保留，Catalog/CLI 的对象发现展示属于后续范围。

---

## 5. Setup 接口

### 5.1 Action

```ts
type SetupAction =
  | "install"      // 首次安装：扩展目录不存在
  | "update"       // 覆盖安装：扩展目录已存在且版本变化
  | "uninstall"    // 卸载：删除后端与插件私有状态
  | "status";      // 只查询：不得写文件、不得下载、不得执行安装动作
```

### 5.2 Context

```ts
interface SetupContext {
  /** 本次执行的动作；插件必须按 action 幂等处理。 */
  action: SetupAction;

  /** 本次选中的 backend id；默认全量，--backend 可缩小范围。 */
  backends: string[];

  /** 扩展身份；id/version 来自 manifest，不可伪造。 */
  extension: { id: string; name: string; version: string };

  /** 宿主平台；只暴露 os/arch。 */
  host: { os: "linux" | "darwin" | "win32"; arch: string };

  paths: {
    /** 安装根；插件不应直接读写根目录。 */
    root: string;

    /** 扩展安装目录；只读，位于 data/extensions/<id>。 */
    extensionDir: string;

    /** 扩展可写数据目录；位于 data/extension-data/<id>。 */
    dataDir: string;

    /** 指定 backend 的安装目录；由宿主校验，必须位于 dataDir 内。 */
    backendDir(id: string): string;

    /** 插件临时目录；随扩展数据保留，由插件自行清理。 */
    tempDir: string;

    /** gateway.yaml 路径；只能通过 ctx.config 写入 extensions.<id>.config。 */
    config: string;

    /** secrets.yaml 路径；只读路径，密钥写入仍走 extensions secret。 */
    secrets: string;
  };

  /** 写宿主日志；转发到 CLI reporter。 */
  log(message: string): void;

  /** 汇报阶段进度；不影响结果。 */
  progress(phase: string, detail?: string): void;

  /** 文件能力；写入受 dataDir/tempDir 限制，extensionDir 只读。 */
  exists / mkdir / remove / rename / copy / readFile / writeFile / sha256 / extract;

  /** 下载到指定路径；只允许 https，可选 sha256 校验。 */
  download(url, dest, opts);

  /** 拉取文本/JSON；用于版本检查、清单读取。 */
  fetchText(url, opts);
  fetchJson(url, opts);

  /** 执行外部命令；支持 cwd/env/timeout，默认 shell=false。 */
  run(command, args, opts);

  /** 插件私有配置；写入 extensions.<id>.config，并按 config_schema 校验。 */
  config: {
    get(): Record<string, unknown>;
    patch(value: Record<string, unknown>): void;
    replace(value: Record<string, unknown>): void;
    unset(paths: string[]): void;
  };

  /** 插件自由状态；写入 extension-data/<id>/state.json。 */
  state: {
    read(): unknown;
    write(value: unknown): void;
  };

  /** 后端安装状态；写入 extension-data/<id>/backends.json。 */
  backendState: {
    read(id: string): unknown;
    write(id: string, state: unknown): void;
    clear(id: string): void;
  };
}
```

### 5.3 边界

- setup 在独立子进程 + IPC 中执行。
- 默认超时 10 分钟。
- 不是安全沙箱。
- 写操作限制在 `dataDir` / `tempDir`。
- `extensionDir` 只读。
- `status` 不得写文件、不得下载、不得执行安装动作。

---

## 6. 存储与配置

### 6.1 目录

```text
data/
├── extensions/<extension-id>/
│   ├── adapter.json           # V1 仓库包元数据（旧式安装可无）
│   ├── asg-extension.json
│   ├── index.mjs              # V1 固定入口（旧式安装入口名由 manifest 指定）
│   ├── gateway.yaml           # V1 随包私有配置（旧式安装可无）
│   ├── .installation.json     # V1 安装收据（旧式安装可无）
├── extension-data/<extension-id>/
│   ├── state.json
│   ├── backends.json
│   ├── backends/<backend-id>/
│   └── tmp/
├── repository-cache/          # 静态适配器仓库索引缓存
├── source-state.sqlite        # 源配额/轮换/临时等待状态库；source_state.persistent=true（默认）时按需创建
├── search-results.sqlite      # 搜索分页快照；按搜索 ID 与页码读取，保留 7 天
├── plugin-cache.sqlite        # 插件缓存库；仅声明 cache 且实际使用 ctx.cache 时按需创建
└── plugin-index.sqlite        # 插件向量索引库；仅声明 index 且实际调用 ctx.index 时按需创建
```

`<root>/repositories.yaml` 是独立的静态适配器仓库配置（不写入 `gateway.yaml`）；V1 包的安装、来源与 Python 接口见[适配器运行时契约](adapter-runtime-contract.md)。

### 6.2 配置

```text
gateway.yaml
  source_state                # 源状态持久化（persistent 默认 true；false 使用宿主内存，详见使用指南）
  search.routing.distribution / fetch.distribution  # 分发模式 0/1/2（默认 2，详见使用指南）
  plugin_cache                # 顶层插件缓存配置（字段与默认值见 3.6）
  plugin_index                # 顶层插件向量索引配置（enabled 默认 false，见 3.7）
  embedding                   # 共享文本向量来源配置（索引与语义重排复用，见 3.7）
  extensions.<extension-id>.config
  extensions.<engine-id>.quota                # 第三方搜索扩展逐源配额（完整 engineId，语义见使用指南）
  extensions.<extension-id>.storage_account   # 可选、非敏感账户别名（持久缓存/索引/文件授权共用，见 3.6）
  extensions.<extension-id>.bindings.<source>.transport   # 仅 V1 包内来源的传输覆盖

secrets.yaml
  extensions.<extension-id>.<name>
```

规则：

- 配置按 `config_schema` 校验。
- 默认值只在运行期补齐，不写回文件。
- secrets 权限 `0600`。
- config / secret 写入后整站重启。
- extension 生命周期不自动重启。
- `plugin_cache` 与 `plugin_index` 为网关顶层配置；`storage_account` 由宿主显式配置，不属于 `config` / secret，也不写入 `pluginConfig`；其持久作用域隔离适用于缓存、向量索引与文件授权/元数据，语义见 3.6。缓存库与索引库均按需创建；Node 运行环境缺少内置 `node:sqlite` 时 `ctx.cache` 缺省，索引另需启用 embedding 探针成功与 `sqlite-vec`。
- `extensions.<extension-id>.bindings.<source>.transport` 只用于 V1 包内声明的私有 MCP 来源，按来源完整替换 `transport`；只在该 Node 宿主进程装配时合成，不写回包内文件或磁盘主配置，不跨进程隐式同步或热替换。规则见[适配器运行时契约](adapter-runtime-contract.md) 3.4。

### 6.3 backends.json

```json
{
  "example-cli": {
    "installed": true,
    "enabled": true,
    "version": "1.0.0",
    "path": "/.../extension-data/example-plugin/backends/example-cli"
  }
}
```

- 插件 setup 写入。
- 核心只读。
- 缺失或损坏时按未安装展示，不影响 list。

---

## 7. CLI 接口

### 7.1 V2 命令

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
asg extensions config <id> ...
asg extensions secret <id> ...
```

### 7.2 重启矩阵

| 命令 | 自动重启 |
| --- | --- |
| `extensions repo ...` / `extensions search` | 否，只读配置/索引缓存或只读 |
| `extensions install [repo:]adapterId` | 否，只写磁盘；已运行进程不热加载 |
| 旧式 `extensions install` / `setup` / `remove` | 否 |
| `extensions config` / `secret` | 是，整站重启一次 |
| `extensions list` | 否，只读 |

用户对包内私有 MCP 来源的传输覆盖写入 `gateway.yaml → extensions.<id>.bindings.<source>.transport`（按来源完整替换 `transport`，不写回包内文件；规则见[适配器运行时契约](adapter-runtime-contract.md) 3.4）。

### 7.3 `extensions list --json`

展示层可以扁平投影；数据模型仍使用 `identity` / `spec`。

```json
{
  "extensions": [
    {
      "id": "example-plugin",
      "name": "Example",
      "version": "0.2.0",
      "description": "示例扩展",
      "provides": ["fetch"],
      "path": "data/extensions/example-plugin",
      "backends": [
        {
          "id": "example-cli",
          "name": "Example CLI",
          "description": "示例命令行后端",
          "aliases": ["example"],
          "installed": true,
          "enabled": true,
          "version": "1.0.0"
        }
      ],
      "fetch_channels": [
        {
          "id": "example:cli",
          "platform": "example",
          "channel": "cli",
          "name": "Example CLI",
          "description": "通过本地 CLI 抓取",
          "aliases": ["example"],
          "extension_id": "example-plugin",
          "backend_ids": ["example-cli"],
          "installed": true,
          "enabled": true
        }
      ],
      "search_engines": []
    }
  ]
}
```
