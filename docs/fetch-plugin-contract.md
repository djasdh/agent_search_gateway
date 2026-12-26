# 抓取 Provider 契约（FetchProvider）

本文定义抓取插件（fetch provider）与抓取通道（fetch channel）的统一契约：
平台 ID、`match` / `enabled` / `available` 语义、密钥引用与结果约定。

> 现行契约只接受 V2 manifest（`asg-extension.json`，`api_version: 2`）；运行期类型统一为
> `FetchProvider`。第三方插件的身份来自 manifest，配置、密钥与后端只读
> `ctx.pluginConfig` / `ctx.pluginSecrets` / `ctx.pluginBackends`，不注入宿主
> `settings` / `secrets` / `getSecret` / `logger`。第三方 `fetch` 实际调用总能获得只读请求级
> `ctx.signal`（调用方取消与顶层 `fetch.timeout_ms` 整次总期限合并）；`enabled` / `available` 等元数据钩子只拿私有上下文，
> 与 `setup` 一样不注入 `signal` 或任何服务，`match(url)` 不接收上下文。
> 基础设施服务（`cache` / `index` / `http` / `fetch` / `browser` / `files` / `mcp`）仅在 manifest `services`
> 声明且可用时于 `runtime.search` / `fetch` / `resolve` 实际调用注入；API、可用性、超时/取消、安全边界及共享 loader
> 生命周期见 [Extension V2 接口契约](extension-v2-contract.md) 3.6–3.8。

## 平台与通道由扩展声明

核心不再维护平台/通道注册表。平台 ID、通道 ID、别名和能力都来自已安装扩展：

- V2 manifest 的 `fetch_channels[].id` 使用 `platform:channel`，platform 取第一段前缀；
- 入口可以导出 `channels`；不导出时 manifest 的 `fetch_channels` 只用于展示；
- 通道对象是静态元数据，不参与 URL 选源；
- 入口 `capabilities` 是可选的本地能力目录说明对象数组 `{ name, description?, aliases?, examples? }[]`；内部 `FetchChannel.capabilities` 仍为字符串数组；
- 本地通用抓取的 `sourceId` 为 `builtin:web`，提供 `html` / `text` / `pdf` / `binary` 能力（见 `src/fetch/capabilities.ts`）。`search_capabilities(tool="fetch")` 返回的 `sourceId` 可用作普通 URL 的 `source`；不传则按 URL 自动分发。`source` 选择提供方，不选择插件内部的通道或能力名。
- 网关另内置原生商业抓取源 `native:tavily`、`native:firecrawl`（默认关闭，配置与凭据见[使用指南](usage.md)）；已启用时同样出现在 `search_capabilities(tool="fetch")` 目录（能力名 `html`，提取普通网页正文并转 Markdown），禁用时隐藏，缺凭据或配额耗尽/冷却中暂不可用（`available: false`）。

### 通道契约

```ts
interface FetchChannel {
  id: string;             // `${platform}:${channel}`
  platform: string;
  channel: string;
  displayName: string;
  kind: "cli" | "http" | "session";
  capabilities: readonly string[]; // 通道能力名；内部仍为字符串数组
  aliases?: readonly string[];
  probe?(ctx: ChannelContext): Promise<ChannelProbe>;
  dispose?(): Promise<void>;
}
```

- `CliChannel` 额外提供 `command` 与 `run(args, opts)`；
- `HttpChannel` 额外提供 `request(input, init)`；
- 所有 CLI 通道共用 `runCliProcess(command, args, opts)`：`execFile`、永不
  `shell: true`、默认 `maxBuffer` 4MB、超时与 spawn 失败都收敛成 `CliResult`。
- 当前通道对象是**静态元数据**；运行时执行仍由插件内部的 router / CLI / HTTP
  实现完成（例如 Bilibili 仍按动作路由到 kukemc / yt-dlp / article）。

### Provider 声明通道

```ts
export const exampleProvider: FetchProvider = {
  id: "example-plugin",
  // ...
  capabilities: [
    {
      name: "page",
      description: "抓取示例站点页面",
      aliases: ["示例页面"],
      examples: ["https://example.com/article/123"],
    },
  ],
  channels: [
    {
      id: "example:cli",
      platform: "example",
      channel: "cli",
      displayName: "Example CLI",
      kind: "cli",
      capabilities: ["page"],
    },
  ],
};
```

`channels` 是维护面/通道层的元数据，不参与 URL 选源。入口 `capabilities` 可省略，省略时为 `[]`；元素只要求 `name` 必填，`description` / `aliases` / `examples` 均可选，供本地 `search_capabilities` 发现；`FetchChannel.capabilities` 内部仍为字符串数组。

## Provider 契约

```ts
interface FetchCapability {
  name: string;               // 必填，非空
  description?: string;
  aliases?: readonly string[];
  examples?: readonly string[];
}

interface FetchProvider {
  id: string;                 // 由 manifest.id 覆盖；运行期 provider 身份统一使用它
  platform?: string;          // 可选回退值；缺省从 fetch_channels[0].id 前缀或 manifest.id 派生
  displayName: string;        // 由 manifest.name 覆盖
  description?: string;       // 源说明（本地能力目录元数据）
  aliases?: readonly string[];
  capabilities?: readonly FetchCapability[]; // 可省略；省略时为 []；description / aliases / examples 可选
  requires?: readonly FetchProviderRequirement[];
  channels?: readonly FetchChannel[]; // 通道 capabilities 仍为字符串数组

  match(url: URL): boolean;
  // enabled / available 只拿私有上下文（pluginConfig / pluginSecrets / pluginBackends），无 signal 或服务。
  enabled?(ctx: PluginPrivateContext): boolean;
  available?(ctx: PluginPrivateContext): boolean;
  fetch(url: URL, ctx: FetchProviderContext): Promise<FetchProviderResult>;
}
```

`FetchProvider` 的 provider 身份统一使用 `id`（等于 `manifest.id`）；`FetchCapability.name` 是必填能力名。

Loader 统一从 V2 manifest 派生外部 provider 的身份：`id` 取 `manifest.id`，
`displayName` 取 `manifest.name`，`description` 取入口 `fetch.description`（缺省回退 `manifest.description`）；
`platform` 优先级为入口 `platform` > `fetch_channels[0].id` 前缀 > `manifest.id`。

三个方法的分工：

| 方法 | 语义 | 是否参与选源 |
| --- | --- | --- |
| `match(url)` | 纯 URL 判断是否由该插件接管；不读配置、正常不应抛错；抛错时中止本次抓取请求 | 是 |
| `enabled(ctx)` | 统一开关（如 `ctx.pluginConfig?.enabled`）；返回 false 时跳过该 provider，继续后续匹配及原生商业抓取/内置 Web 兜底；抛错时中止本次抓取请求 | 是 |
| `available(ctx)` | 维护面可用性（健康检查 / 列表） | **否** |

### 普通 URL 的选源与回退

完整配置与优先级可操作说明见[使用指南](usage.md#4-原生商业抓取)。规则如下：

1. **直达内置 Web**：`web@` 引用、显式 `source: "builtin:web"` 以及插件内的 `ctx.fetch.page` 直接使用内置通用 Web 抓取，跳过平台插件匹配与原生商业抓取。
2. **平台插件匹配优先**：未显式指定来源的普通 URL 按注册顺序检查 `enabled(ctx)`、`match(url)`。禁用或不匹配的插件跳过，不计失败；匹配钩子抛错时中止选源并报告脱敏错误。插件接管后旧规则不变：执行失败（抛错、`ok: false` 等）只在其余匹配插件间按原顺序回退，每个插件最多一次，首次成功即停止；全部插件失败也不转交原生商业抓取、内置 Web、FlareSolverr 或浏览器。插件请求不读写通用抓取缓存。
3. **显式插件来源**：`source` 可指定一个插件的精确 `sourceId` 优先尝试；指定插件必须已注册、启用且匹配 URL，否则返回 `FETCH_SOURCE_INVALID`，不发起抓取，失败只在其他匹配插件间回退。
4. **通用商业抓取**：没有平台插件接管时，按 `fetch.distribution` 顺序依次尝试已启用、有凭据、未处于配额耗尽/冷却等待中的原生商业抓取源 `native:tavily`、`native:firecrawl`（默认 `tavily` 在前；`0` 随机、`1` 严格轮询、`2` 顺序打满，默认 `2`），全部失败或暂不可用后由现有内置 Web 抓取（直连/FlareSolverr/浏览器回退）兜底。显式 `source: "native:tavily"` / `"native:firecrawl"` 时，该源未知、禁用或不可用（含额度耗尽）返回 `FETCH_SOURCE_INVALID`，不出站也不回退；有效时置顶，执行失败后继续其余可用原生源与内置 Web 兜底。原生商业源成功返回原始正文，不写 Web 通用缓存；回退 Web 成功沿用 Web 缓存。内置 Web 不参与 `fetch.distribution` 排序与逐源额度状态。
5. **结果与错误汇总**：首次成功只返回正常结果。回退成功（插件回退、原生源回退或 Web 兜底）时，正文之外只报告先前的错误码与次数 `errorCounts`，例如 `FETCH_HTTP_STATUS × 2`，不列来源与失败详情。Python 通过 `errorCounts` 返回，MCP 通过第二个文本块返回，CLI 将两个文本块分行显示。全部失败时按尝试顺序列出各来源的 ID、错误码与原因，顶层错误码沿用首次失败的错误码。

Python 用 `fetch(target, source=记录或来源ID, render=..., offset=..., max_chars=...)`，MCP `fetch` 用 `target`（普通 http/https URL 或对象引用；无旧 `url` 别名）与普通 URL 的 `source` / `render` / `offset` / `max_chars`，CLI 用 `asg fetch <url|ref> --source <来源ID>`（向 MCP 发送 `target`）。普通 URL 自动匹配或显式 `source` 选择；`web@`、`file@`、其他对象引用和插件内的 `ctx.fetch.page` 不参与该选择（`web@` / `ctx.fetch.page` 直达内置 Web）。普通 URL 与 `web@` 支持 `max_chars` / `offset`（`web@` 传给 `resolve` 并返回实际来源、`url`、`next_offset`、`truncated`，不重复携带与 `text` 相同的 `data` 正文）；`web@` 不接受 `source` / `render` 覆盖，其余对象引用不接受 `max_chars` / `offset` / `source` / `render`，传入时返回 `FETCH_PARAM_INVALID`。`target` 中带 scheme 的 URL 优先按 URL 处理（含 `@` 的路径/查询仍是普通 URL），无 scheme 且含 `@` 的引用走对象读取。

顶层 `fetch.timeout_ms` 限制一次抓取的总耗时（默认 15000 ms），所有插件、原生商业抓取与内置 Web 尝试共享该期限和取消信号；原生源自身 `timeout_ms` 默认 5000 ms 且不能延长总期限，单源超时记为本次尝试失败并继续后续路径（总期限未到）。DNS、重定向、浏览器回退、插件请求、原生源切换与正文处理都不重置期限。
调用方取消或总期限到达时，网关中止 `ctx.signal` 并结束等待，沿用 `FETCH_TIMEOUT`，文本区分取消与超时；取消/超时后不再发起后续尝试。
插件自行抛错或中止仍按插件失败处理。通过声明的服务发起请求时，`timeoutMs` 只能缩短、不能超过宿主 `fetch.timeout_ms`，
并遵循契约 3.8 的协议/凭据/SSRF/跨域重定向/有界读取约束（含一次性 `ReadableStream` 请求体在需保留请求体的重定向处不可重放，返回 `FETCH_NETWORK`）；`ctx.fetch.page` 始终直达内置通用 Web 抓取、不再次进入 fetch 插件分发或原生商业抓取。

### 对象命名空间保留

网关保留 `web@` / `file@` 对象命名空间：`web@` 直达内置通用 Web 抓取（跳过 URL 插件接管与原生商业抓取、不提供版本），`file@` 只读取文件存储。第三方扩展不能声明 `manifest.id` 为 `web` / `file` 的 `objects`；对象读取通过入口 `resolve`，规则见 [扩展](extensions.md) 与 [V2 接口契约](extension-v2-contract.md)，不经 `FetchProvider` 分发。

对象读取与 URL 抓取共用顶层 `fetch.timeout_ms` 整次总期限：`web@` 超时返回 `FETCH_TIMEOUT`，第三方对象宿主超时返回 `OBJECT_TIMEOUT`；对象 `resolve` 仅在真正调用方取消时返回 `OBJECT_ABORTED`，插件自身抛错仍按原契约透传错误码或 `OBJECT_RESOLVE_FAILED`。

### 上下文

```ts
interface FetchProviderContext {
  pluginConfig?: Readonly<Record<string, unknown>>; // 外部插件私有配置
  pluginSecrets?: Record<string, string>;           // 外部插件密钥
  pluginBackends?: PluginBackends;                  // V2 声明 backends 时注入
  readonly signal?: AbortSignal;                    // 实际 fetch 调用总会注入的只读取消信号；元数据钩子不提供
  cache?: PluginCache;                              // 以下服务仅声明且可用时于 fetch 实际调用注入
  index?: PluginIndex;
  http?: PluginHttp;
  fetch?: PluginFetch;                              // 通用 page / extract，不递归分发插件
  browser?: PluginBrowser;
  files?: PluginFiles;
  mcp?: PluginMcp;                                 // 调用该插件获授权的 MCP 来源
}
```

- 外部插件只读 `ctx.pluginConfig` / `ctx.pluginSecrets`；声明了 `backends` 时还可以读
  `ctx.pluginBackends`。loader 总是隔离上下文，不注入宿主
  `settings` / `secrets` / `getSecret` / `logger`。
- 第三方 `fetch` 实际调用总能获得只读 `ctx.signal`（调用方取消与 `fetch.timeout_ms` 整次总期限合并），
  插件应让自有 HTTP / CLI 请求与它协作取消；`enabled` / `available` 等元数据钩子只收到私有上下文，
  不注入 `signal` 或任何服务，`setup` 也没有这些字段；`match(url)` 直接使用 URL 参数，不读上下文。
- `ctx.cache` / `ctx.index` / `ctx.http` / `ctx.fetch` / `ctx.browser` / `ctx.files` / `ctx.mcp` 仅在 manifest 声明对应
  `services` 且可用时于 `fetch` 实际调用注入；未声明或可用性不满足时字段缺省，其它服务与功能照常。
  各服务互相独立，例如 `plugin_cache` 关闭不影响 `ctx.http` / `ctx.fetch` / `ctx.files`；`ctx.index` 还需
  `plugin_index.enabled=true`（默认关闭）、embedding 探针成功与 `sqlite-vec`；`ctx.browser` 还需 `browser.enabled` 开启（已装配浏览器池；启用后的启动/渲染失败是调用错误，不会使字段缺省）。
  `ctx.files` 私有读写仅限自身作用域；`fetch.files_route` 开启时返回的 `url` 是公开 `/files/<sha256>` 链接，不按账号鉴权，关闭时无 `url`。
  句柄仅当次 `fetch` 调用有效，不得跨调用保存；在 `cache.remember` 共享 loader 内调用各服务默认跟随共享任务
  生命周期，`remember` 的共享加载仍须使用传入的 `sharedSignal`。完整 API（`IndexHit` 可直接作候选，按需将 `similarity` 显式转为 `score`）、
  作用域、取消与关闭语义见 [Extension V2 接口契约](extension-v2-contract.md) 3.6–3.8。
- `pluginConfig` 来自 `gateway.yaml → extensions.<manifest id>.config`，由 manifest 的
  `config_schema` 校验并补齐默认值，递归冻结。声明了 schema 时即使没有用户配置也会注入。
- `pluginSecrets` 来自 `secrets.yaml → extensions.<manifest id>.<name>`；`env:NAME` 已解析，
  空值不注入。
- `pluginBackends` 提供 `ids` / `dir(id)` / `state(id)`，只在 manifest 声明了非空
  `backends` 时存在。
- `match(url)` **不注入配置也不包装**：只能看 URL；只有 `enabled` / `available` / `fetch`
  能读配置。
- loader 总是隔离包装外部 provider 的 `enabled` / `available` / `fetch`（即使没有私有配置或
  密钥）；`ctx.pluginConfig` / `ctx.pluginSecrets` / `ctx.pluginBackends` 在对应数据缺失时
  可能为 `undefined`，插件应自己给默认值。

```ts
export const exampleProvider: FetchProvider = {
  // ...
  enabled: (ctx) => ctx.pluginConfig?.enabled !== false,
  async fetch(url, ctx) {
    // ctx.signal 总是存在且只读；已合并调用方取消与宿主 fetch.timeout_ms 整次总期限。
    const res = await globalThis.fetch(url, { signal: ctx.signal });
    if (!res.ok) {
      await res.body?.cancel();
      return {
        ok: false,
        status: res.status,
        finalUrl: res.url || url.toString(),
        errorCode: "EXAMPLE_HTTP",
        errorMessage: `HTTP ${res.status}`,
      };
    }
    return {
      ok: true,
      status: res.status,
      contentType: res.headers.get("content-type") ?? "text/html",
      finalUrl: res.url || url.toString(),
      html: await res.text(),
    };
  },
};
```

## 密钥：`env:` 引用

`secrets.yaml` 里的字符串支持 `env:NAME`：

```yaml
extensions:
  example-fetch:
    api_key: env:EXAMPLE_API_KEY
```

- 只支持 `env:NAME`；`env:` 前后允许空白。
- 环境变量缺失时解析为空串（等同未配置，不报错）。
- 非 `env:` 的值按字面原文作为密钥值使用。
- **推荐**：生产环境用环境变量注入密钥，不建议长期把明文密钥写在本程序的
  `secrets.yaml` 里。

外部插件读 `ctx.pluginSecrets`：

```ts
const apiKey = ctx.pluginSecrets?.api_key; // 已解析 env:，未配置时 undefined
```

- 键是 `extensions.<manifest id>.<name>`。
- 用 `asg extensions secret <id> --name <name> --stdin` 写入（值只从 stdin 读，不回显）。
- `requires` 目前只作为维护面元数据，不参与 URL 选源；缺密钥时请在 `available()` 里自行判断
  （或直接让 `fetch()` 返回稳定错误码）。

## 结果约定

`FetchProviderResult` 约定：

- 成功：`ok: true` + `bytes` 或 `html` 二选一；
- 失败：`ok: false` + `errorCode` / `errorMessage`，可选 `status`、`finalUrl`；
  核心不再白名单平台错误码，`errorCode` 原样透传并加 `[CODE]` 前缀；
- 插件自管 headers / cookies / 会话 / 逐跳重定向，网关只看产物；
- 抓取产物落盘或元数据写入失败即视为本次抓取失败，不返回不可用的下载链接或 `file@` 引用。

## 新增一个抓取 Provider

官方插件仓库：`djasdh/agent-search-gateway-plugin-{bilibili,weibo,cnki}`。
第三方插件按 `docs/extensions.md` 的 manifest 与单文件 ESM 约定发布，核心不内置平台实现。

1. 不需要改核心平台表：V2 manifest 用 `fetch_channels[].id` 声明平台/通道，
   平台前缀由第一段派生。
2. 在插件仓库实现 `FetchProvider`：填写 `id` / `displayName` /
   `description` / `aliases` / 可选的 `capabilities`（`{ name, description?, aliases?, examples? }[]`）/ `requires`，
   并实现 `match` 与 `fetch`；`channels[].capabilities` 仍用字符串数组。provider 身份统一使用 `manifest.id`；
   能力对象的 `capabilities[].name` 仍必填。
3. `match` 只做纯 URL 判断；开关与参数读 `ctx.pluginConfig`（如
   `enabled: (ctx) => ctx.pluginConfig?.enabled !== false`）；维护面信息写到
   `available(ctx)` 与 `requires`；在 `channels` 里声明该平台实际使用的通道。
   `fetch` 内使用只读 `ctx.signal` 协作取消自有请求，不要把插件私有超时当作宿主总期限。
   需要基础设施时在 manifest `services` 声明并在实际 `fetch` 调用使用 `ctx.cache` / `ctx.index` / `ctx.http` /
   `ctx.fetch` / `ctx.browser` / `ctx.files` / `ctx.mcp`（未声明或不可用时判空，句柄不跨调用保存）。
4. 在 `asg-extension.json` 的 `config_schema` 里声明私有配置；用户用
   `asg extensions config <id> --set key=value` 修改，密钥用
   `asg extensions secret <id> --name <name> --stdin` 写入。不需要改核心
   `settings/schema.ts`。platform 从 `fetch_channels[0].id` 前缀派生。
5. 插件入口导出命名 `fetch`，由 `asg extensions install` 安装到
   `data/extensions/<id>/`；首次 MCP 会话初始化时自动加载。声明 `backends` 时，运行时用
   `ctx.pluginBackends.dir(id)` 取后端目录。
6. 补测试：URL 匹配、`enabled` 返回 false 时跳过并回退、`enabled` / `match` 抛错中止请求、配置默认值、协作取消/超时、结果字段与错误码。

运行期按已加载扩展构造 provider 集合，构造时检查重复 `id`，重复直接 `throw`，避免静默覆盖。
`FetchService` 负责选源和回退，每次把一个已选 provider（或通用路径）交给 `directFetch`，后者不再查注册表。

## 外部插件

`FetchProvider` 与 `src/fetch/channels/` 是稳定契约。运行时加载由
`src/extensions/loader.ts` 负责：扫描 `data/extensions/<id>/asg-extension.json`，按 V2
manifest 的 `provides` 读取命名导出 `fetch` / `engine`，再注入运行期 provider 集合与 gateway
engine overlay。加载器为实际 `fetch` 调用注入私有上下文、只读 `signal` 与按声明可用的服务句柄；
元数据钩子、`match` 与 `setup` 不注入 `signal` 或任何服务。扩展根目录 `data/extensions` 不存在视为正常（无扩展）；
单个坏包只记录该插件错误并隔离，不影响其它插件；宿主加载器整体异常（非单个插件错误）会使首次 MCP 会话初始化失败（HTTP 500，可重试）与 CLI 明确失败；HTTP 监听已先启动，不是服务器启动失败。
安装、校验与发布流程见 `docs/extensions.md`。

插件与网关同进程运行，没有沙箱；只安装可信来源。
