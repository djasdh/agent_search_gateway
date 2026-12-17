# Extension V2 接口契约

- 状态：运行期唯一契约
- 当前版本：0.5.1 只接受 V2 manifest（`asg-extension.json`，`api_version: 2`）
- 本文描述现行 V2 接口

---

## 0. 范围

本文定义：

- V2 manifest 自描述（含可选业务对象声明）
- 运行时 `FetchProvider` / `FetchChannel` / `EngineProvider` 接口
- 业务对象读取入口 `resolve`
- catalog 只读模型
- setup 钩子接口
- 存储与配置接口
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

  /** 搜索源声明；可选，仅用于展示（补展示名）。 */
  search_engines?: ExtensionSearchEngine[];

  /** 业务对象声明；可选，非空时入口需导出 resolve。 */
  objects?: ExtensionObjectDefinition[];

  /** 扩展私有配置的 JSON Schema 子集；值写入 extensions.<id>.config。 */
  config_schema?: Record<string, unknown>;
}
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

  /** 展示名；缺省用 id。 */
  name?: string;
}
```

### 2.6 业务对象（objects）

```ts
interface ExtensionObjectDefinition extends Described {
  /** 对象类型；必填，非空且同一插件内唯一。 */
  type: string;

  /** 引用写法说明；可选。 */
  ref_syntax?: string;

  /** 引用示例；可选，元素必须是字符串。 */
  examples?: string[];

  /** 对象数据 schema；必填对象；只作声明元数据，不走 config_schema 校验。 */
  schema: Record<string, unknown>;
}
```

- `objects` 可省略或为空；声明非空时，`id` 不能是网关保留的 `web` / `file`。
- `type` 必填且插件内唯一；`schema` 必填且必须是对象。
- `schema.type` 为 `"array"`，或 `schema.type` 是包含 `"array"` 的数组时，必须声明 `schema.items`。
- `description` / `ref_syntax` / `examples` 可选；`examples` 必须是字符串数组。
- `schema` 仅保留作为对象发现元数据：网关不按它校验私有配置或 `resolve` 返回的 `data`，也不把它当 `config_schema` 解析。当前声明保存在 loader / 运行时 `ObjectPlugin.objects` 中，尚未进入 CLI/Catalog 展示面（规划）。
- 对象按 `<manifest.id>@<address>` 寻址，由入口可选导出的 `resolve` 读取（见 3.4）。

### 2.7 校验规则

当前 `src/extensions/manifest.ts` 在 manifest 解析阶段强制校验：

- `api_version` 必须为 `2`。
- `id`、`version`、`entry`、`provides` 按现有扩展规则校验；`provides` 可为空数组。
- `objects` 可省略；非空时 `id` 不能为 `web` / `file`，`objects[].type` 非空且插件内唯一。
- `objects[].schema` 必填对象；`schema.type` 为 `"array"` 或包含 `"array"` 时必须声明 `schema.items`；`examples` 必须是字符串数组。
- `objects[].schema` 不做 `config_schema` 深度校验，也不会在运行时按它校验 `data`。
- `config_schema` 按配置 schema 子集校验。

以下为规范约束；当前 manifest 解析与运行时加载不强制（兼容优先，后续若收紧会另行说明）：

- `backends[].id` 唯一。
- `backends[].aliases` 非空、去重。
- `fetch_channels[].id` 必须为 `platform:channel`。
- 同一扩展内所有 channel id 的 platform 前缀必须一致。
- `fetch_channels[].backends` 可省略或为空；非空时元素唯一、必须存在于 `backends[]`、不能跨 channel 共用。
- 一个 backend 可以不被任何 channel 引用。
- channel alias 不能映射到不同 channel。
- `search_engines` 可省略；声明时仅用于展示，`id` 必须为 `gateway.search:*` 或 `gateway.reverse_image:*`。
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
      "description": "示例搜索源"
    }
  ],
  "objects": [
    {
      "type": "example.item",
      "description": "示例业务对象",
      "ref_syntax": "example-plugin@item=123",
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
interface FetchProvider {
  /** 运行时扩展 ID；必须等于 manifest.id。 */
  id: string;

  /** 平台回退值；缺省时由 manifest channel 前缀或 manifest.id 决定。 */
  platform?: string;

  /** 展示名；缺省由 manifest.name 决定。 */
  displayName?: string;

  /** 纯 URL 判断是否接管；不读配置、不抛业务错误。 */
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

  /** 通道能力；只在运行时使用，不写 manifest。 */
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
```

外部 engine 必填 `capabilities` 与 `runtime.search`，`id` 必须为 `${group}:${name}`；
`runtime.kind` 只允许 `"search"` / `"reverse_image"`。`options` 只包含上列三个字段，没有
`limit` / `hot` / `timeoutMs`；内部字段统一 camelCase，`SourceCapability` 没有 `options` 字段。
入口既有搜索接口（`id` / `group` / `name` / `runtime.search` / `capabilities` 等）保持不变。

成功返回的 `results` 必须是 `SearchCandidate[]`，可另带可选的 `display`：

- 公共候选只包含上列七个字段：`ref` / `text` / `key` / `version` / `score` / `range` / `ranges`；`range` 与 `ranges` 互斥。
- 网关校验每个候选 `ref`：按首个 `@` 解析，`web@` 必须是合法 http/https URL，`file@` 必须是 64 位小写十六进制 SHA256，其余前缀必须是已加载的对象插件；`key` / `version` 非空；`ranges` 有序、不重叠、不越界。
- 只按 `SearchCandidate` 读取成功结果，不双读旧网页数据项（`url` / `title` / `content` / `engine`）；展示信息只能放 `display.items`，按 `results` 原始下标对齐（与 `ref` 无关），仅用于渲染，不参与身份、去重、排序或 `engine_boost`；缺失不伪造，非法展示值会被降级或丢弃。
- `display` 还可带 `answers` / `corrections` / `suggestions` / `infoboxes` 等返回级展示字段。

所有 `runtime.kind`（包括反图）统一使用 `search(query, options, ctx)`，没有 `routing()` 或
`runtime.plan()`。反图源的 `query` 是图片 URL 或 `file@...` 引用，插件从 `ctx.files.get(ref)`
同步取得 `{ ref, name, contentType, size }`，需要字节时用 `ctx.files.openReadStream(ref)` 读流；
`ctx.files` 仅对本次请求有效。

外部入口只声明 `requiresV2`（限 `secret:<name>` 或
`config:extensions.<manifest id>.config.<path>`）与 `enabledPathV2`（指向
`extensions.<manifest id>.config.<path>`）；loader 加载时归一化为内部 `requires` / `enabledPath`。
第三方搜索插件的配置、密钥与后端只使用 `pluginConfig` / `pluginSecrets` / `pluginBackends`；
`ctx.config` / `ctx.secrets` 为空对象，`ctx.logger` 可选。fetch 上下文只含 `pluginConfig` /
`pluginSecrets` / `pluginBackends`，不提供 `logger`。
参见[召回与最终返回](engine-provider.md#21-召回与最终返回051)。

### 3.4 业务对象读取（resolve）

入口可选命名导出：

```ts
interface ObjectPluginContext {
  pluginConfig?: Readonly<Record<string, unknown>>;
  pluginSecrets?: Record<string, string>;
  pluginBackends?: PluginBackends;
}

type ObjectResolveFunction = (
  address: string,
  options: { version?: string; signal: AbortSignal },
  ctx: ObjectPluginContext,
) =>
  | Promise<{ type: string; data: unknown; version?: string }>
  | { type: string; data: unknown; version?: string };
```

- manifest `objects` 非空时，loader 读取入口命名导出 `resolve`（`provides: []` 也可只声明对象）；缺少 `resolve` 时只记录该插件的加载错误，不影响其它插件。
- `address` 是 `ref` 中第一个 `@` 之后的原样内容，不做解码、大小写转换或 URL 规范化；`ctx` 只含插件自身的 `pluginConfig` / `pluginSecrets` / `pluginBackends`，不提供宿主 `config` / `secrets` / `logger`。
- 返回的 `type` 必须非空且已在该插件 `manifest.objects` 中声明；`data` 必须存在（自有属性且不为 `undefined`）；`version` 可选，若提供必须是非空字符串，且请求指定了 `version` 时必须与其一致，否则 `OBJECT_VERSION_MISMATCH`。
- `resolve` 抛错即失败；失败不转交给 URL 抓取或其它插件，网关不猜测 `address` 类型。插件异常对象带非空字符串 `code` 时，网关去除首尾空白后作为失败 `code` 透传（建议使用 `OBJECT_*` 形式的大写稳定标识，如 `OBJECT_DENIED` / `OBJECT_DISABLED`）；否则使用 `OBJECT_RESOLVE_FAILED`。网关补齐原始 `ref`，返回 `{ ref, type, data, version? }`。
- 取消通过 `signal` 透传，调用方中止时返回 `OBJECT_ABORTED`；仅调用方 `signal.aborted` 触发取消，插件自身抛出的超时或中止错误不映射为 `OBJECT_ABORTED`。第三方插件 `address` 不能包含 NUL（`\u0000`），否则返回 `OBJECT_INVALID_REF`。

### 3.5 一致性规则

- manifest `fetch_channels` 是静态身份与归属。
- 运行时 `FetchChannel` 是实现形态、能力、探测、释放。
- manifest 不复制 `kind` / `capabilities`。
- entry 导出 `channels` 时，id 集合应与 manifest `fetch_channels` 一致（规范约束；当前 loader 不读取或校验 entry 的 `channels`）。
- entry 不导出 `channels` 时，manifest 仅作目录元数据。
- `manifest.search_engines` 可选且仅用于展示：按 `id` 匹配入口 `engine` 补展示名；运行时以入口导出的 `engine` 为准。
- 入口 `engine` 必填 `id` / `group` / `name` / `runtime.search` / `capabilities`，`id` 必须为 `${group}:${name}`。
- manifest `objects` 只作对象声明；非空时 `id` 不能为 `web` / `file`、`type` 唯一，入口需导出 `resolve`；`schema` 仅随声明保留，未进入 Catalog/CLI 展示。
- `resolve` 返回的 `type` 必须属于 `manifest.objects`；网关不按 `schema` 校验 `data`，失败不回退；插件自定义错误码透传规则见 3.4。
- 搜索结果只认 `SearchCandidate`；`display` 仅展示、按 `results` 原始下标对齐，不参与身份或排序。
- platform 优先级：
  1. entry `FetchProvider.platform`
  2. manifest `fetch_channels[0].id` 前缀
  3. `manifest.id`
- 同一扩展内多个不同 platform 前缀的冲突校验为规范约束；当前 loader 按上方优先级取一个，不额外报错。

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
│   ├── asg-extension.json
│   └── <entry>
├── extension-data/<extension-id>/
│   ├── state.json
│   ├── backends.json
│   ├── backends/<backend-id>/
│   └── tmp/
```

### 6.2 配置

```text
gateway.yaml
  extensions.<extension-id>.config

secrets.yaml
  extensions.<extension-id>.<name>
```

规则：

- 配置按 `config_schema` 校验。
- 默认值只在运行期补齐，不写回文件。
- secrets 权限 `0600`。
- config / secret 写入后整站重启。
- extension 生命周期不自动重启。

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
asg extensions install <owner/repo>[@version] [--backend <id>]... [--no-setup]
asg extensions setup <id> [--backend <id>]... [--status] [--uninstall]
asg extensions list
asg extensions remove <id> [--keep-data] [--force]
asg extensions config <id> ...
asg extensions secret <id> ...
```

### 7.2 重启矩阵

| 命令 | 自动重启 |
| --- | --- |
| `extensions install` / `setup` / `remove` | 否 |
| `extensions config` / `secret` | 是，整站重启一次 |
| `extensions list` | 否，只读 |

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
