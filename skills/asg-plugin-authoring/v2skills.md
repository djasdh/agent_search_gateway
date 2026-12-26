# V2 插件开发指南

本文讲 V2 插件契约（`api_version: 2`）以及静态适配器仓库 V1 发布方式。仓库目录、`adapter.json` 与摘要协议以 [`docs/adapter-repository-contract.md`](../../docs/adapter-repository-contract.md) 为准；安装、加载、进程与 Python 语义以 [`docs/adapter-runtime-contract.md`](../../docs/adapter-runtime-contract.md) 为准。

## 0. 契约边界

- 只接受 V2 manifest：`asg-extension.json`，`api_version: 2`；目录名必须等于 `manifest.id`。
- 插件私有配置写入 `gateway.yaml → extensions.<manifest id>.config`，密钥写入
  `secrets.yaml → extensions.<manifest id>.<name>`；配置键、密钥键都按 manifest id，不是 engineId。
- V1 适配器包根目录必须有非空私有 `gateway.yaml`（随包安装，不合并进主配置），只允许 `search.sources` 与 `extensions.<id>.mcp_sources`；来源 `type: mcp`、`adapter_only: true`，仅在本包内有效，manifest `services` 必须含 `"mcp"`。用户可用主配置 `extensions.<id>.bindings.<source>.transport` 完整替换传输（不改磁盘包文件）。
- 生产端目录按仓库 V1 提供 `repository.json`、`catalog/index.json`、`adapters/<id>/{adapter.json,asg-extension.json,index.mjs,gateway.yaml}`；可选 `README.md`、`verification.json`、`generation.json` 不安装。生产端或网关项目发布到 GitHub 前，先用本地目录仓库验证。
- `search_engines` 可选，仅用于展示；运行时以入口导出的 `engine` 为准。
- `objects` 可选声明业务对象；非空时入口需导出 `resolve(address, { version?, signal }, ctx)`，`provides` 可为 `[]`；对象按 `manifest.id@address` 寻址。
- `services` 可选，元素限 `cache` / `index` / `http` / `fetch` / `browser` / `files`（允许缺省或 `[]`，拒绝重复与未知项；不改变 `provides`）。仅 `runtime.search` / `fetch.fetch` / 对象 `resolve` 实际调用且已声明、可用时获得对应 `ctx.*`；元数据钩子（`capabilities` / `enabled` / `available` / `timeoutMs`）、`match` 与 `setup` 不注入任何服务。可用性：`cache` 需 `plugin_cache.enabled` 与内置 `node:sqlite`；`index` 需 `plugin_index.enabled=true`（默认 `false`）、embedding 启用且启动探针成功、`node:sqlite` 与 `sqlite-vec`；`http` / `fetch` / `files` 声明后沿用现有 fetch 配置；`browser` 需 `browser.enabled` 开启（已装配浏览器池；启用后的启动/渲染失败是调用错误，不会使字段缺省）。未满足时字段缺省，完整规则见 `docs/extension-v2-contract.md` 3.6–3.8。
- 第三方 `fetch` 实际调用总能获得只读 `ctx.signal`（调用方取消与顶层 `fetch.timeout_ms` 整次总期限合并），自有请求/子进程应协作取消；元数据钩子、`setup` 与 `match` 不注入 `signal` 或任何服务（`match` 只读 URL）。`fetch.timeout_ms` 同样约束 `web@`、原生商业抓取回退链与第三方对象读取：`web@` 超时 `FETCH_TIMEOUT`，第三方对象宿主超时 `OBJECT_TIMEOUT`，`resolve` 仅真正调用方取消 `OBJECT_ABORTED`，插件自身异常仍按原契约。
- 安装、setup、卸载不会自动重启网关；`asg extensions config` / `secret` 会整栈重启一次。

---

## 1. 最小 V2 插件

目录：

```text
example-plugin/
├── asg-extension.json
├── index.mjs
├── package.json
└── src/
    ├── index.ts
    ├── fetch.ts
    ├── engine.ts
    └── setup.ts
```

`index.mjs` 是构建产物，只导出命名对象/函数：

```js
export const fetch = { ... };
export const engine = { ... };
export async function setup(ctx) { ... }
```

没有 `fetch` 能力就不要导出 `fetch`；没有搜索源就不要导出 `engine`。
`provides` 与实际导出一致即可。

---

## 2. manifest

完整示例：

```json
{
  "id": "example-plugin",
  "name": "Example Plugin",
  "version": "0.2.0",
  "api_version": 2,
  "description": "示例 V2 插件",
  "provides": ["fetch", "search"],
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
  "services": ["cache", "http"],
  "config_schema": {
    "type": "object",
    "additionalProperties": false,
    "properties": {
      "enabled": {
        "type": "boolean",
        "default": true,
        "description": "是否启用"
      },
      "timeout_ms": {
        "type": "integer",
        "default": 15000,
        "description": "插件私有上游超时（毫秒）；不替代宿主 fetch.timeout_ms 总期限"
      }
    }
  }
}
```

规则：

- 文件名是 `asg-extension.json`；`api_version` 必须是 `2`。
- `version` 必须等于 Release tag 去掉 `v`。
- `fetch_channels[].id` 必须是 `platform:channel`；同一个扩展用同一个 platform 前缀。
- `search_engines` 可省略；声明时用于本地展示名与能力目录说明（`description` 会进入 `search_capabilities`），`id` 只能是 `gateway.search:<name>` 或 `gateway.reverse_image:<name>`；运行时仍以入口 `engine` 为准，不探测上游、不自动调用 `tools/list`。
- `objects` 可省略；非空时 `manifest.id` 不能是 `web` / `file`，`type` 必填且插件内唯一，`schema` 必填且仅作发现元数据（不走 `config_schema` 校验；数组类型须声明 `items`；当前不用于 Catalog/CLI 展示），入口需导出 `resolve`。
- `services` 可省略或为 `[]`；元素只能是 `"cache"` / `"index"` / `"http"` / `"fetch"` / `"browser"` / `"files"`，重复元素或未知服务名会被拒绝；按需声明，不用的服务不要声明。
- `backends[].id` / `aliases` 只描述身份，不写下载地址或版本。
- 当前解析器强制校验范围见 `docs/extension-v2-contract.md` 2.7 节；未知字段会被忽略，其余格式/唯一性约束按契约作为作者规范。

---

## 3. 运行期上下文

fetch、search 与对象 `resolve` 插件只获得自身信息：

```ts
ctx.pluginConfig?: Readonly<Record<string, unknown>>;
ctx.pluginSecrets?: Record<string, string>;
ctx.pluginBackends?: PluginBackends;
// 以下服务仅在实际调用且 manifest.services 声明、可用性满足时注入（契约 3.6–3.8）：
ctx.cache?: PluginCache;
ctx.index?: PluginIndex;
ctx.http?: PluginHttp;
ctx.fetch?: PluginFetch;
ctx.browser?: PluginBrowser;
ctx.files?: PluginFiles;
```

- `pluginConfig` / `pluginSecrets` 分别来自 `extensions.<manifest id>.config` 与
  `extensions.<manifest id>.<name>`（按 manifest id，不是 engineId）。
- 不注入宿主 `settings` / `secrets` / `getSecret`。第三方搜索插件的 `ctx.config` /
  `ctx.secrets` 为空对象，`ctx.logger` 可选；fetch 与对象 `resolve` 不提供 `logger`。
- 第三方 `fetch` 实际调用总能获得只读 `ctx.signal`（合并调用方取消与顶层 `fetch.timeout_ms` 整次总期限），
  插件自有 HTTP / CLI 请求应传入或监听它协作取消；`enabled` / `available` 等元数据钩子与 `setup` 不注入
  `signal` 或任何服务，`match(url)` 不接收上下文。`resolve` 的 `signal` 通过 `options` 传入，`ctx` 本身不含 `signal`。
- 六种服务句柄按 manifest `services` 与可用性只在 `runtime.search` / `fetch.fetch` / `resolve` 实际调用注入，
  仅在当次调用有效、不得跨调用保存；未声明或未满足条件时字段缺省，其它服务与功能照常。各服务互相独立
  （如 `plugin_cache` 关闭不影响 `ctx.http` / `ctx.fetch` / `ctx.files`）。完整 API、可用性、作用域、安全限制与
  生命周期见 `docs/extension-v2-contract.md` 3.6–3.8，下文只列速查。
- 缓存操作均为异步、只缓存 JSON 值；`get` 未命中返回 `undefined`。同一网关进程内相同作用域和键（`scope + key`）的 `remember` 冷加载共享首次 `loader`，等待者独立取消，仅全部等待者取消、本进程成功对同键 `set` / `delete` 或运行期关闭会取消共享任务（`AbortError`）；共享 `loader` 必须使用传入的 `sharedSignal`，不要使用某个等待者的 signal。共享 `loader` 内调用其它服务句柄默认跟随共享任务生命周期；普通调用的服务受本次请求生命周期与运行期关闭约束。`loader` 内注册的异步回调若由外部上下文触发，之后还要调用缓存/服务时须在注册时用 `AsyncResource.bind(callback)` 保留上下文（或只让回调通知并回到 loader 异步链），否则会抛 `CacheError`／按失效句柄处理。跨进程只共享已提交 SQLite 数据，不做在途任务合并、取消或失效；失败、取消或抛错不缓存，成功后无需再 `set` / `delete`。

```js
// signal 来自调用方：fetch 用只读 ctx.signal，search / resolve 用 options.signal
async function getExampleItem(ctx, id, signal) {
  const http = ctx.http;
  if (!http) throw new Error("缺少 http 服务：请在 manifest 声明 services: [\"http\"]");

  const load = async (loadSignal) => {
    const res = await http.request(`https://example.com/items/${encodeURIComponent(id)}`, {
      signal: loadSignal,
    });
    if (!res.ok) {
      await res.body?.cancel();
      throw new Error(`example 请求失败：${res.status}`); // 非成功抛错，不缓存
    }
    return res.json(); // 只返回可 JSON 序列化的值
  };

  if (!ctx.cache) return load(signal); // 无缓存服务时沿用调用方 signal 正常读取
  return ctx.cache.remember(`item:${id}`, 60_000, (sharedSignal) => load(sharedSignal));
}
```

- 反图 `runtime.search` 仅在输入为 `file@...` 或 `image_path`（网关转为 `file@...`）时获得当次只读 `ctx.files`（`get` / `openReadStream`，仅授权本次查询引用，结束即失效且不随共享缓存 loader 延长）；URL 输入不建立额外文件授权（未声明 `files` 时 `ctx.files` 缺省）。声明 `"files"` 时始终获得完整文件服务；存在临时引用时优先匹配它，其余只读自身持久作用域。
- `pluginBackends` 只在 manifest 声明了非空 `backends` 时存在：

```ts
interface PluginBackends {
  readonly ids: readonly string[];
  dir(id: string): string;
  state(id: string): PluginBackendState | undefined;
}

interface PluginBackendState {
  installed: boolean;
  enabled: boolean;
  version?: string;
  path?: string;
}
```

- `dir(id)` 始终返回 `data/extension-data/<扩展 id>/backends/<backend-id>`。
- `state(id)` 读取 `backends.json`，并结合目录是否存在判断 `installed`。
- 不要自己拼 `data/extension-data` 路径。
- 不要读 `ctx.settings`；第三方搜索的 `ctx.config` / `ctx.secrets` 为空对象，配置、密钥、后端只用 `pluginConfig` / `pluginSecrets` / `pluginBackends`。

### 3.1 其他基础设施服务速查

全部为可选：实际调用前先判空，句柄不跨调用保存；`timeoutMs`（若支持）必须为正安全整数且只能缩短宿主 `fetch.timeout_ms`，`signal` 与当前生命周期合并。

```js
async function findSimilar(ctx, query) {
  if (!ctx.index) return [];
  // 主动 put 成功后即可查；delete 的身份是 key ?? ref。
  const hits = await ctx.index.search(query, 10);
  // IndexHit 含 ref / key? / version? / text / range / similarity，没有 score。
  // 可直接 return hits 作为候选（来源分缺省，宿主读取候选时会剥掉额外的 similarity 字段）；
  // 仅当想把语义相似度作为来源分时显式转换：
  return hits.map(({ similarity, ...hit }) => ({ ...hit, score: similarity }));
}

async function fetchAndStore(ctx) {
  // 基础 HTTP：返回有界读取后的标准 Response；拒绝 URL 凭据/私网/危险头，跨域重定向不带凭据和正文。
  // 同源重定向若需保留请求体而 body 是一次性 ReadableStream，不能重放，会报 FETCH_NETWORK 并取消重定向响应体。
  if (ctx.http) {
    const res = await ctx.http.request("https://example.com/api", {
      headers: { accept: "application/json" },
      timeoutMs: 5_000,
    });
    if (!res.ok) await res.body?.cancel();
  }

  // 通用抓取：不递归进入 fetch 插件；extract 纯本地提取；page 默认 render="auto"。
  if (ctx.fetch) {
    const page = await ctx.fetch.page("https://example.com/article", {
      render: "auto",
      maxChars: 8_000,
    });
    const extracted = await ctx.fetch.extract("<h1>标题</h1><p>正文</p>", "https://example.com/");
  }

  // 浏览器渲染：返回隔离 context 中的 HTML；仅声明 browser 且 browser.enabled 开启时存在。
  // 启用后的浏览器启动/渲染失败是调用错误，不会使 ctx.browser 缺省。
  if (ctx.browser) {
    const html = await ctx.browser.render("https://example.com/spa", { timeoutMs: 8_000 });
  }

  // 网络文件：私有读写限当前插件 + 账户作用域；get / openReadStream 同步，不暴露本地路径。
  // 返回的 url（仅 fetch.files_route 开启时存在）是公开 /files/<sha256> 链接，不按账号鉴权，持 URL 可访问。
  if (ctx.files?.put && ctx.files.download) {
    const file = await ctx.files.put(Buffer.from("正文"), {
      name: "note.txt",
      contentType: "text/plain",
    });
    const downloaded = await ctx.files.download("https://example.com/a.png", { name: "a.png" });
    const meta = ctx.files.get(file.ref);
    const stream = ctx.files.openReadStream(downloaded.ref);
    if (stream) {
      for await (const chunk of stream) {
        // 在当前调用内处理每块字节。
      }
    }
    return meta;
  }
}
```

索引详细了解见契约 3.7（含空文本/空分段会整体替换为空、显式 `search` 才触发按需重建）；HTTP/抓取/浏览器/文件与共享 loader 生命周期见契约 3.8。

---

## 4. 实现 fetch

入口导出的 `fetch` 对象形状是 **`FetchProvider`**。

```js
export const fetch = {
  // 可选：本地能力目录说明（供 search_capabilities 发现）；可省略，省略时为 []。
  // description / aliases / examples 均可选，name 必填。
  capabilities: [
    {
      name: "page",
      description: "抓取示例站点页面",
      aliases: ["示例页面", "example page"],
      examples: ["https://example.com/"],
    },
  ],

  // 只判断 URL，不读配置；正常不应抛错（抛错会中止本次请求）。
  match(url) {
    return url.hostname === "example.com";
  },

  // 统一开关；返回 false 跳过并回退后续/通用抓取，抛错会中止本次请求。
  enabled(ctx) {
    return ctx.pluginConfig?.enabled !== false;
  },

  // 维护面可用性；不参与选源。
  available(ctx) {
    return ctx.pluginBackends?.state("example-cli")?.installed === true;
  },

  async fetch(url, ctx) {
    const dir = ctx.pluginBackends.dir("example-cli");
    // ctx.signal 总是只读且存在：已合并调用方取消与宿主 fetch.timeout_ms 整次总期限。
    // 自有 HTTP / CLI 请求请传入或监听它协作取消；不要另设覆盖宿主总期限的计时器。
    if (ctx.signal.aborted) {
      return { ok: false, errorCode: "EXAMPLE_ABORTED", errorMessage: "抓取已取消" };
    }

    // 用 dir 里的 CLI / 资源完成抓取。
    // 返回 { ok: true, bytes } 或 { ok: true, html }。
    return {
      ok: true,
      contentType: "text/html",
      bytes: Buffer.from(`<html><body>${dir}:${url.href}</body></html>`),
    };
  },

  // 可选：静态通道元数据；manifest 的 fetch_channels 只做展示与 platform 派生。
  // 通道 capabilities 内部仍为字符串数组（与入口 FetchProvider.capabilities 的对象数组不同）。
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

platform 派生优先级：

```text
入口 fetch.platform > manifest.fetch_channels[0].id 前缀 > manifest.id
```

V2 manifest 不写 `platform` 字段。provider 身份统一使用 `id`（由 `manifest.id` 覆盖）；
`capabilities[].name` 是能力名，仍然保留。

入口 `capabilities` 可省略，元素为 `{ name, description?, aliases?, examples? }`（`description` / `aliases` / `examples` 可选），
用于本地能力目录 `search_capabilities` 的检索与展示；旧的非空字符串数组会被拒绝。通道 `channels[].capabilities`
仍为字符串数组。抓取目录还包含本地 `builtin:web`（能力名 `html` / `text` / `pdf` / `binary`，见 `src/fetch/capabilities.ts`）与已启用的原生商业抓取源 `native:tavily` / `native:firecrawl`（禁用原生源隐藏，缺凭据或配额耗尽/冷却时 `available: false`）。

抓取服务先检查平台插件 `enabled(ctx)` → `match(url)`：未显式指定来源时按注册顺序匹配，插件接管后执行失败只尝试其他匹配插件，每个插件最多一次，成功即停；插件接管后不回退到原生商业抓取、内置 Web、FlareSolverr 或浏览器渲染，也不读写通用抓取缓存。`enabled` 或 `match` 抛错会**中止本次请求**；`available(ctx)` 只用于维护面，不参与选源。显式插件来源未知、禁用或不匹配 URL 报 `FETCH_SOURCE_INVALID`，不发起抓取；失败同样只在其他匹配插件间回退。
没有平台插件接管的普通 URL，按 `fetch.distribution`（`0` 随机 / `1` 严格轮询 / `2` 顺序打满，默认 `2`）依次尝试启用且可用的原生商业抓取源，最后内置 Web 抓取兜底；显式 `source: "native:tavily"` / `"native:firecrawl"` 时，该源未知、禁用或不可用（含额度耗尽）报 `FETCH_SOURCE_INVALID` 且不回退，有效时排在最前，执行失败后继续其余可用原生源与内置 Web 兜底。显式 `builtin:web`、`web@` 与 `ctx.fetch.page` 直达内置 Web；原生成功不写 Web 通用缓存，回退 Web 成功沿用 Web 缓存。能力发现隐藏禁用的原生搜索/抓取源，缺凭据或配额耗尽/冷却时源标记 `available: false`。
回退成功仅附 `errorCounts`（错误码和次数），全部失败才按尝试顺序逐个报告来源/错误码/原因；所有插件、原生与 Web 尝试共用取消信号和 `fetch.timeout_ms` 整次总期限（不因回退重置），原生源自身 `timeout_ms` 默认 5000 ms，单源超时记为本次失败并继续后续路径（总期限未到）。配置与默认额度依据见 `docs/usage.md` 与 `docs/source-quota-providers.md`。
`enabled(ctx)` / `available(ctx)` 只收到私有上下文（不注入 `signal` 或任何服务），`match(url)` 只读 URL。
`fetch.timeout_ms`（默认 15000 ms）是 `fetch` / `web@` / 原生商业抓取回退链 / 第三方对象读取共用的整次总期限；接管后的
`fetch` 实际调用总能获得只读 `ctx.signal`（调用方取消 + 总期限），插件应协作取消自有 HTTP / CLI 请求。
宿主超时或调用方取消返回 `FETCH_TIMEOUT`，插件自身异常视为该插件执行失败。

---

## 5. 实现 search

```js
export const engine = {
  id: "gateway.search:example",
  group: "gateway.search",
  name: "example",
  displayName: "Example Search",
  description: "示例搜索源：支持关键词与热榜",
  aliases: ["示例搜索", "example-search"],

  // 必填：类别与召回能力直接声明，字段用 camelCase，没有 options 字段。
  // description / aliases / examples 是本地能力目录元数据，供 search_capabilities 检索与展示；
  // 能力 aliases 仅用于发现，不参与类别路由。
  capabilities(ctx) {
    return [
      {
        category: "example",
        own: true,
        requiresQuery: true,
        description: "示例关键词搜索",
        aliases: ["示例搜索", "关键词搜索"],
        examples: ["数据库事务", "示例查询"],
        recall: { mode: "count", defaultLimit: 10, maxLimit: 50 },
      },
      {
        category: "example_hot",
        own: true,
        requiresQuery: false,
        description: "获取当前热榜",
        aliases: ["热榜"],
        examples: ["今日热榜"],
        recall: { mode: "source" },
      },
    ];
  },

  // 外部元数据只用 V2 字段；loader 加载时归一化为内部 enabledPath / requires。
  // enabledPathV2 只能指向 extensions.<manifest id>.config 下的开关。
  enabledPathV2: ["extensions", "example-plugin", "config", "enabled"],
  // 需要依赖时另写 requiresV2，例如 ["secret:token"] 或
  // ["config:extensions.example-plugin.config.timeout_ms"]。

  available(ctx) {
    return ctx.pluginConfig?.enabled !== false;
  },

  enabled(ctx) {
    return ctx.pluginConfig?.enabled !== false;
  },

  runtime: {
    kind: "search",

    // 统一签名；options 包含 categories / recallLimit? / language? / safesearch? / signal，没有 limit / hot / timeoutMs。
    async search(query, options, ctx) {
      // 搜索端可使用可选的 ctx.logger；fetch 上下文没有 logger。
      ctx.logger?.info("example search");
      const timeout = Number(ctx.pluginConfig?.timeout_ms ?? 15000);
      const hot = options.categories.some(
        (item) => item.trim().toLowerCase() === "example_hot",
      );
      const limit = options.recallLimit ?? 10;

      // 成功返回 { ok: true, results, latencyMs, display?, billing? } 或
      // { ok: false, error: { kind, message, category?, ... }, latencyMs, billing? }。
      // results 只含 SearchCandidate 的七个字段：ref / text / key? / version? / score? / range | ranges；
      // 展示信息放 display.items，按 results 原始下标对齐，仅用于渲染，缺失不伪造。
      const ref = `web@https://example.com/search?q=${encodeURIComponent(query)}`;
      return {
        ok: true,
        latencyMs: 0,
        results: [
          {
            ref,
            text: `Example: ${query}`,
            score: 1,
          },
        ],
        display: {
          items: [
            {
              title: `Example: ${query}`,
              content: `timeout=${timeout} hot=${hot} limit=${limit}`,
              engines: ["example"],
            },
          ],
        },
      };
    },
  },
};
```

入口 `engine` 必填 `id` / `group` / `name` / `runtime.search` / `capabilities`，`id` 必须为
`${group}:${name}`，`runtime.kind` 只允许 `"search"` / `"reverse_image"`。

没有 `routing()`，也没有 `runtime.plan()`。反图源同样使用 `runtime.kind: "reverse_image"` 与
`search(query, options, ctx)`：`query` 是图片 URL 或 `file@...` 引用。仅输入为 `file@...` 或 `image_path`
（网关转为 `file@...`）时获得当次只读 `ctx.files` 视图：用 `ctx.files.get(ref)` 同步取得
`{ ref, name, contentType, size }`，用 `ctx.files.openReadStream(ref)` 读流；仅授权本次查询引用，结束即失效且不随共享缓存 loader 延长。
URL 输入不建立额外文件授权（未声明 `"files"` 时 `ctx.files` 缺省）；声明 `"files"` 时始终获得完整文件服务，并叠加该临时引用。

成功返回的 `results` 必须是 `SearchCandidate[]`，不再使用旧网页数据项（`url` / `title` / `content` /
`engine`）；展示字段只能放可选的 `display`（`items` 按 `results` 原始下标对齐），仅用于渲染，不参与
身份、去重、排序或 `engine_boost`。既有搜索入口接口保持不变。

**可选 `billing`（新契约）**：成功与失败结果都可带 `billing`，源可不报告；缺失不等于零，显式零保留。
字段仅 `upstreamCalls?: number`（非负整数）、`usage?: Array<{ unit: string; amount: number }>`（单位非空、数量有限且非负）、
`cost?: { currency: string; amount: number; estimated: boolean }`（币种非空、金额有限且非负、`estimated` 必填）。
非法字段/项由网关丢弃并记录诊断，不丢弃合法候选；旧字段 `calls` / `billedCalls` / `estimatedCostUsd` /
`billingKnown` 不解释为已知用量。汇总只按相同单位、相同币种、相同实报/估算口径，部分已知标明覆盖；
当次观测汇总只用于本次请求，不跨请求累计；源配额用量由网关 `SourceState` 按显式策略单独记录（见 `docs/usage.md`）。

**错误分类**：插件只提取事实（状态码、明确的类别证据、脱敏有界上游码、明确重试提示、网络阶段等），
网关统一归一化一次并输出标准类别与公开码：`invalid_request`→`SEARCH_INVALID`；
`authentication`/`permission_denied`→`SEARCH_AUTH_REQUIRED`；`timeout`→`SEARCH_TIMEOUT`；
`rate_limited`/`quota_exhausted`/`network`/`unsupported`/`unavailable`/`protocol_error`/`invalid_response`/`unknown`→`SEARCH_UPSTREAM`；
`cancelled` 是内部取消终态。插件自报的 `invalid_request` 按 `invalid_response` 处理；非法候选/畸形响应归
`invalid_response`，不归咎调用者参数。HTTP 200 不覆盖业务失败，400/422 不自动等于调用者非法，402/429
不凭状态或关键词推断额度耗尽。插件自身只返回当次调用结果；逐源配额、轮换游标及明确耗尽/限流等待由网关 `SourceState` 按显式 `quota`／官方默认策略统一管理（默认持久化于 `<root>/data/source-state.sqlite`，可切宿主内存），插件不读写该状态；配置与分发见 `docs/usage.md`。插件可显式使用隔离缓存/文件/索引。网关独立保存 7 天分页快照，仅传搜索 ID 和 `page` 时读取，不重复调用插件。

`manifest.search_engines` 可选，用于本地展示名与能力目录：按 `id` 匹配入口 `engine` 补展示名和说明
（`search_engines[].description` 优先，缺省回退入口 `description` / `manifest.description`）；运行时仍以入口
`engine.id` 为准。展示名优先级为入口 `displayName` > `search_engines[].name` > `manifest.name`，入口
`aliases` 进入源目录，既用于目录检索，也参与显式选源/路由的源标识解析（精确 `sourceId` 优先，按源名 / 源 ID / 别名唯一匹配，歧义或未知拒绝）。`search_engines` 元数据不触发上游访问或 MCP `tools/list`。
CLI 类别覆盖只能绑定 `capabilities(ctx)` 实际声明的类别，不会补造未声明类别。
网关自身的搜索源实例（SearXNG、MCP HTTP/stdio）在 `gateway.yaml → search.sources.<id>` 显式配置，
字段与 MCP 输入/输出映射见 `docs/gateway-protocol.md` 1.1；旧顶层 `searxng`、`search.routing.searxng_role` 等旧入口启动即拒绝。

### 5.1 可选：对象声明与 resolve

manifest 可声明 `objects`；非空时入口导出 `resolve`（不要求 `provides` 含 search/fetch，`provides` 可为 `[]`）：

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

```js
// index.mjs：对象按 <manifest.id>@<address> 寻址
export async function resolve(address, { version, signal }, ctx) {
  // options.signal 总是传入，用于协作取消，自有请求应响应它；宿主另行强制总期限并区分错误码。
  // ctx 含 pluginConfig / pluginSecrets / pluginBackends，以及声明且可用的服务句柄（cache/index/http/fetch/browser/files），不含 signal。
  // address 原样传入。type 必须在 manifest.objects 中声明，data 必须存在；抛出异常即失败，不回退其它读取。
  return { type: "example.item", data: { id: address }, version: "1" };
}
```

- `type`、`schema` 必填，`type` 插件内唯一；`schema` 仅作发现元数据，不走 `config_schema` 校验，数组类型须声明 `items`，当前不用于 Catalog/CLI 展示。
- `aliases` 可选，填写用户查找该对象时常用的业务称呼，每项为非空白字符串。用 `description` 交代参数的含义和来源、`ref_syntax` 给出模板、`examples` 展示完整引用。
- 网关保留 `web` / `file` 对象命名空间，声明 `objects` 的 `manifest.id` 不能是 `web` / `file`。
- 返回 `{ type, data, version? }`；请求了 `version` 时返回版本必须一致，否则 `OBJECT_VERSION_MISMATCH`。失败不转交 URL 抓取或其它插件，网关不猜测地址类型。
- `fetch.timeout_ms` 是 `fetch` / `web@` / 第三方对象读取共用的整次总期限；第三方对象宿主总期限到期返回 `OBJECT_TIMEOUT`，`web@` 超时沿用 `FETCH_TIMEOUT`。只有真正调用方 `signal` 取消才返回 `OBJECT_ABORTED`；插件内部超时/中止/抛错仍按原契约透传非空 `code` 或返回 `OBJECT_RESOLVE_FAILED`，不会伪装成宿主超时或调用方取消。
- `address` 不能包含 NUL（`\u0000`），否则返回 `OBJECT_INVALID_REF`；插件抛错可带非空字符串 `code`（建议 `OBJECT_*` 形式，如 `OBJECT_DENIED` / `OBJECT_DISABLED`）并去除首尾空白后作为失败码透传，否则返回 `OBJECT_RESOLVE_FAILED`。

### 5.2 本地能力目录（`search_capabilities`）

网关 MCP 还暴露只读工具 `search_capabilities`，用于查询本地搜索源、抓取与对象能力目录：

- 参数：`query` 可选（省略或空白时列出全部；所有匹配模式统一最多 256 字符）；`match` 可选 `fuzzy`（默认）/ `exact` / `regex`；`tool` 可选 `search` / `fetch` / `object`（省略时检索全部）；`limit` 为 1–50 的整数，默认 10。
- `object` 的 `capability` 为 `{ type, searchable, description?, aliases?, refSyntax?, examples? }`。业务别名只用于发现，读取对象仍须使用实际引用。
- 返回：按 `limit` 和 `page`（默认 1）分页，`structuredContent` 含 `page`、`page_size`、`total`（分页前匹配总数）、`total_pages` 与 `results`，同时有单个精简 `text` 摘要块（不回显 `query` 原文，超出文本预算时提示查看 `structuredContent`）。
- 结果项字段：`{ tool, sourceId, displayName, description?, available, capability }`。`search` 的 `capability` 为 `{ category, requiresQuery, description?, aliases?, examples? }`（`sourceId` 可直接填入 `search` 的 `engines` 数组，`category` 可直接填入 `categories` 数组）；`fetch` 的 `capability` 为 `{ name, description?, aliases?, examples? }`。能力未提供 `description` 时回退到类别说明；公开展示/说明文本每项或单条示例最多 500 字，`examples` 最多 10 条；仅输出公开元数据，敏感文本、能力 `aliases` 与 fetch `capability.name` 会脱敏但不覆盖 `sourceId`、搜索 `category` 及搜索源路由 `aliases` 等标识/路由字段。
- 匹配范围：`search` 匹配源名、源 ID、别名、类别与类别别名/说明、源说明、能力说明、能力别名与示例；`fetch` 匹配 provider ID、展示名、别名、说明与能力对象的 `name` / `description` / `aliases` / `examples`；`object` 匹配插件 ID、展示名、说明与对象类型、说明、业务别名、引用模板和示例。匹配规则见 `docs/gateway-protocol.md` 6.3。
- 让 search 插件可被发现：填好 `manifest.search_engines[].description`、入口 `displayName` / `description` / `aliases`、`capabilities` 返回项的 `description` / `aliases` / `examples`（能力 `aliases` 仅用于本地发现，不参与类别路由）。让 fetch 插件可被发现：填好入口 `description` / `aliases` 与可选的 `capabilities: { name, description?, aliases?, examples? }[]`（可省略；`channels[].capabilities` 仍为字符串数组）。
- 抓取目录包含本地 `builtin:web`（能力名 `html` / `text` / `pdf` / `binary`）、已启用原生商业抓取源 `native:tavily` / `native:firecrawl` 与已加载平台插件；禁用原生源隐藏，缺凭据或配额耗尽/冷却中的源暂不可用（`available: false`）。抓取来源的 `sourceId` 可传给 `fetch` 的 `source`。
- **与 MCP 标准 `tools/list` 区分**：`tools/list` 是 MCP 客户端发现网关工具 schema 的协议方法；`search_capabilities` 是通过 `tools/call` 调用的网关只读能力目录工具，不自动调用或枚举上游 MCP 的 `tools/list`。

示例结果（`structuredContent`）：

```json
{
  "total": 1,
  "results": [
    {
      "tool": "search",
      "sourceId": "gateway.search:example",
      "displayName": "Example Search",
      "description": "示例搜索源：支持关键词与热榜",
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
}
```

---

## 6. setup 安装后端

声明了 `backends` 就应导出 `setup(ctx)`。manifest 解析与网关加载不预检该导出；CLI 的 setup 阶段（安装/更新/卸载及 `extensions setup`）会执行并检查它，`--no-setup` 可跳过执行。setup 在独立子进程中跑：

```js
import path from "node:path";

export async function setup(ctx) {
  const backendId = "example-cli";
  const dir = ctx.paths.backendDir(backendId);

  if (ctx.action === "status") {
    return {
      installed: await ctx.exists(dir),
      path: dir,
    };
  }

  if (ctx.action === "uninstall") {
    await ctx.remove(dir, { recursive: true, force: true });
    await ctx.backendState.clear(backendId);
    return { installed: false };
  }

  // install / update
  await ctx.mkdir(dir, { recursive: true });
  const archive = path.join(dir, "example-cli.tar.gz");
  await ctx.download("https://example.com/example-cli.tar.gz", archive, {
    sha256: "<64 位 hex>",
  });
  await ctx.extract(archive, dir);
  await ctx.remove(archive, { force: true });

  await ctx.backendState.write(backendId, {
    installed: true,
    enabled: true,
    version: "1.0.0",
  });

  return { installed: true, version: "1.0.0" };
}
```

运行期用同一个 backend id：

```js
const dir = ctx.pluginBackends.dir("example-cli");
const state = ctx.pluginBackends.state("example-cli");
if (!state?.installed) {
  return { ok: false, errorMessage: "example-cli 未安装" };
}
```

注意：

- 多后端插件按 `ctx.backends` 循环，只处理本次选中的 backend id；单后端示例可以直接硬编码。
- `install` / `update` 都可能传 `install`，实现要幂等。
- setup 只写 `ctx.paths.backendDir(id)` / `ctx.paths.tempDir`。
- 下载只允许 https；强烈建议同时给 `sha256`。
- `backendState.write` 不是必须，但建议写，否则 `state(id).enabled` 可能是 false。
- `setup` 上下文不含 `signal` 或任何基础设施服务（`cache` / `index` / `http` / `fetch` / `browser` / `files` 都不注入 `setup`）；需要网络或命令时使用上面提供的 setup RPC API 并设置合适的超时。

---

## 7. 配置与密钥

私有配置：

```bash
asg extensions config example-plugin --set enabled=false
asg extensions config example-plugin --set timeout_ms=20000
```

写入位置：

```yaml
extensions:
  example-plugin:
    config:
      enabled: false
      timeout_ms: 20000
```

密钥：

```bash
asg extensions secret example-plugin --name token --stdin
```

```yaml
extensions:
  example-plugin:
    token: env:EXAMPLE_TOKEN
```

配置键与密钥键都按 manifest id（不是 engineId）读写。运行期只读 `ctx.pluginConfig` /
`ctx.pluginSecrets`；搜索端可选使用 `ctx.logger`，fetch 不提供 `logger`。插件私有 `config.timeout_ms`
只约束自身上游请求；宿主顶层 `fetch.timeout_ms` 仍是 `fetch` / `web@` / 原生商业抓取回退链 / 第三方对象读取的整次总期限，
不能被私有配置替代。配置与密钥不写进 `gateway.yaml` 顶层。

基础设施宿主配置（`gateway.yaml → plugin_cache`、`plugin_index`、`embedding`、`extensions.<manifest id>.storage_account`）及存储、作用域、可用性与 API 规则见 `docs/extension-v2-contract.md` 3.6–3.8。`plugin_index.enabled` 默认关闭，复用 `embedding` 配置且需启动探针成功与 `sqlite-vec`。`storage_account` 是宿主可选的稳定非敏感账户别名，独立于 `.config` / secret 与 `engine.account`，仅用于插件 + 账户的持久作用域隔离（缓存、向量索引与文件授权/元数据共用）；多账户插件仍应将业务用户维度纳入缓存 key / 索引身份，换账号必须换别名。`ctx.files` 的私有授权不约束 HTTP 下载路由：`fetch.files_route` 开启时返回的 `url` 是公开 `/files/<sha256>` 链接，不按账号鉴权，持有 URL 即可访问；关闭路由时没有 `url`。

---

## 8. 构建与发布

`package.json` 建议：

```json
{
  "type": "module",
  "scripts": {
    "build": "tsc",
    "typecheck": "tsc --noEmit",
    "test": "vitest run"
  }
}
```

### 8.1 静态适配器仓库 V1（推荐）

生产端 `asg-adapters` 仓库根目录：

```text
<repository>/
├── repository.json              # schema_version: 1，catalog: "catalog/index.json"
├── catalog/
│   └── index.json               # 目录条目：版本、能力、packageSha256、status 等
└── adapters/
    └── <adapterId>/
        ├── adapter.json         # 安装元数据；原始字节摘要即 packageSha256
        ├── asg-extension.json   # V2 manifest
        ├── index.mjs            # 单文件入口，entry 固定 index.mjs，不得依赖包外文件
        ├── gateway.yaml         # 非空私有 MCP 来源与 mcp_sources
        ├── README.md            # 可选，不安装
        ├── verification.json    # 可选，不安装
        └── generation.json      # 可选，不安装
```

`adapter.json` 形状（`files` 只含三个安装文件，值为原始字节的 64 位小写 SHA-256；`adapter.json` 自身不放进 `files`，由索引 `packageSha256` 锁定，内容必须稳定、不含时间等易变信息）：

```json
{
  "schema_version": 1,
  "id": "example-plugin",
  "version": "0.2.0",
  "kind": "extension",
  "gateway_min": "0.7.0",
  "requires": { "commands": [], "credentials": [] },
  "files": {
    "asg-extension.json": "<sha256>",
    "index.mjs": "<sha256>",
    "gateway.yaml": "<sha256>"
  }
}
```

发布前必须用正式 ASG 做 manifest 解析、真实加载/运行验证，并从正式 `discover(tool="search")` 能力目录提取 `catalog/index.json` 的 `capabilities`（非空；`object.sourceId` 等于 `adapterId`）。`status` 只记录真实业务状态 `passed`/`partial`/`failed`/`untested`；结构失败或摘要不符的包不得进入索引，也不得发布为可安装包。包内容变化必须提升 `version`。按协议 3.3 顺序发布（先文件、最后目录索引；GitHub 单提交）。

**GitHub 发布前本地验证**（生产端与网关项目都可先使用本地目录仓库）：在网关根创建独立 `repositories.yaml`，或运行：

```sh
asg --root /path/to/asg-root extensions repo add local /path/to/asg-adapters
asg --root /path/to/asg-root extensions repo list
asg --root /path/to/asg-root extensions repo update local
asg --root /path/to/asg-root extensions search --repo local "示例"
asg --root /path/to/asg-root extensions install local:example-plugin
```

前提：本地仓库根已包含上面的 V1 文件，适配器所需命令/凭据/绑定已准备（缺失时安装返回不可用及 `missing`，不阻止落盘）。安装后，Python 脚本可用 `install("local:example-plugin")` 在当前宿主立即使用，或先 `discover(..., repository="local")` 再 `install(record)`。CLI 安装只写磁盘，不会重启运行中的网关；同源有效安装离线复用，不隐式升级。若残留在另一宿主加载的版本，需重启该宿主后生效；没有热替换或后台同步。

### 8.2 旧式 GitHub Release（保留兼容）

Release 至少三个资产：

```text
asg-extension.json
index.mjs
SHA256SUMS
```

```bash
npm ci
npm run build
sha256sum index.mjs asg-extension.json > SHA256SUMS
gh release create v0.2.0 index.mjs asg-extension.json SHA256SUMS
```

旧式 Release 仍可由 `asg extensions install <owner/repo>[@version]` 安装（只带 V2 manifest；缺失 `asg-extension.json` 会失败）。新分发优先使用静态适配器仓库 V1。

---

## 9. 检查清单

- [ ] `asg-extension.json` 的 `api_version` 是 `2`
- [ ] `version` 与 Release tag 一致
- [ ] `entry` 是单个 `.mjs` / `.js` 文件，不含路径
- [ ] `provides` 与入口导出一致
- [ ] `fetch_channels[].id` 是 `platform:channel`，platform 前缀一致
- [ ] fetch provider 身份统一为 `id` / `manifest.id`；能力 `capabilities[].name` 保留；可选 `capabilities` 为 `{ name, description?, aliases?, examples? }[]`（可省略，`description` / `aliases` / `examples` 可选）；`channels[].capabilities` 仍为字符串数组
- [ ] 普通 URL 平台插件匹配优先，可指定优先来源；每个插件最多尝试一次，已接管后仅在匹配插件间回退，不回退原生源或内置 Web；未匹配时依次尝试启用的原生商业抓取源并由内置 Web 兜底；显式 native 优先（未知/禁用/不可用报 `FETCH_SOURCE_INVALID`，不回退），显式 `builtin:web`、`web@` 与 `ctx.fetch.page` 直达内置 Web；`enabled` / `match` 抛错中止选源；回退成功仅 `errorCounts`，全败详细且共用取消/总期限
- [ ] `search_engines` 可选；声明时 `id` 是 `gateway.search:*` / `gateway.reverse_image:*`，并填 `description`（仅本地展示与能力目录元数据）
- [ ] `engine` 的 `displayName` / `description` / `aliases` 与 `capabilities` 的 `description` / `aliases` / `examples` 完整准确，便于 `search_capabilities` 发现（能力 `aliases` 仅发现，不参与类别路由）；不依赖上游 `tools/list` 或语义模型
- [ ] 声明 `backends` 时导出了 `setup(ctx)`
- [ ] setup 幂等，`install` / `status` / `uninstall` 都能重复跑
- [ ] setup 只写 `ctx.paths.backendDir(id)` / `tempDir`
- [ ] 搜索返回 `results` 为 `SearchCandidate[]`（不再返回旧网页字段），展示信息放可选 `display.items` 且按 `results` 原始下标对齐
- [ ] 如报告用量，只用新 `billing` 字段（`upstreamCalls` / `usage[] { unit, amount }` / `cost { currency, amount, estimated }`），不伪造缺失为零、当次观测不跨请求累计、不依赖旧计费字段
- [ ] 错误只提供事实；不把源侧错误标成 `invalid_request`，非法候选/畸形响应走 `invalid_response` → `SEARCH_UPSTREAM`；插件不读写网关跨请求源状态（配额/轮换/临时等待，由网关 `SourceState` 管理，见 `docs/usage.md`）
- [ ] 声明 `objects` 时 `type` 唯一、`schema` 按规则声明且不走 `config_schema` 校验，入口导出 `resolve`；`manifest.id` 不为 `web` / `file`
- [ ] `engine` 必填 `capabilities(ctx)` 与 `runtime.search`，`id` 为 `${group}:${name}`，`runtime.kind` 只允许 `search` / `reverse_image`
- [ ] 没有 `routing()` / `runtime.plan()`；`options` 只用 `categories` / `recallLimit` / `signal` / `language` / `safesearch`
- [ ] 外部元数据只写 `requiresV2`（限 `secret:<name>` 或 `config:extensions.<manifest id>.config.<path>`）/ `enabledPathV2`（指向 `extensions.<manifest id>.config.<path>`）
- [ ] `services` 只声明实际使用的六种服务之一或多个（`cache` / `index` / `http` / `fetch` / `browser` / `files`，无重复/未知项）；代码对每个 `ctx.*` 缺省判空，仅在 `runtime.search` / `fetch` / `resolve` 实际调用中使用、不跨调用保存句柄；元数据钩子、`match` 与 `setup` 不依赖任何服务
- [ ] 使用缓存时 `remember` 使用传入的 `sharedSignal`，失败/取消/抛错不缓存且不重复 `set` / `delete`；共享 loader 内其他服务默认跟随共享任务，普通调用受请求生命周期与关闭约束；loader 内外部触发的异步回调若继续调用缓存/服务，已用 `AsyncResource.bind` 保留上下文（或回到 loader 异步链）
- [ ] 使用索引时 `ctx.index` 判空（`plugin_index.enabled` 默认 `false`，需 embedding 启用且探针成功与 `sqlite-vec`）；`delete` 用 `key ?? ref` 身份；命中保留 `ref/key?/version?/text/range/similarity`，可直接作为候选返回（不设 `score`，宿主按候选结构读取会剥掉 `similarity`），仅当把语义相似度作为来源分时才显式设 `score`；插件自行决定写入内容，不依赖自动写入或召回
- [ ] 使用 `ctx.http` / `ctx.fetch` / `ctx.browser` / `ctx.files` 时遵循契约 3.8 的协议/凭据/SSRF/跨域重定向/大小限制与取消；一次性 `ReadableStream` 请求体在需保留请求体的重定向处不可重放（`FETCH_NETWORK`）；`ctx.fetch.page` 不再分发 fetch 插件；`ctx.files` 的 `get` / `openReadStream` 为同步且不跨作用域读取
- [ ] `ctx.browser` 缺失只代表未声明或 `browser.enabled` 未开启/未装配浏览器池；启用后的浏览器启动/渲染失败是调用错误，`ctx.browser` 仍存在
- [ ] 区分 `ctx.files` 私有授权与 `/files` 路由：私有读写仅自身插件 + 账户作用域；`fetch.files_route` 开启时返回的 `url` 是公开 `/files/<sha256>` 链接（不按账号鉴权，持 URL 可访问），关闭时无 `url`
- [ ] 同一份配置内管理多个业务用户时，缓存键/索引身份必须包含业务用户维度；`extensions.<id>.storage_account` 是宿主持久作用域别名（缓存/索引/文件授权共用），不能替代键内用户隔离，切换账户必须更换该别名；不把密钥/登录态写入别名
- [ ] 运行期只用 `pluginConfig` / `pluginSecrets` / `pluginBackends`（及声明且可用的服务句柄），配置、密钥按 manifest id 注入
- [ ] 第三方搜索 `ctx.config` / `ctx.secrets` 为空对象，搜索端 `ctx.logger` 可选；fetch 与对象 `resolve` 无 `logger`
- [ ] 第三方 `fetch` 实际调用总能获得只读 `ctx.signal`（调用方取消 + `fetch.timeout_ms` 整次总期限），自有 HTTP / CLI 请求协作取消；元数据钩子、`match` 与 `setup` 不注入 `signal` 或任何服务
- [ ] `fetch.timeout_ms` 是 `fetch` / `web@` / 第三方对象读取的整次总期限，服务请求的 `timeoutMs` 只能缩短它；`web@` 超时 `FETCH_TIMEOUT`、第三方对象宿主超时 `OBJECT_TIMEOUT`、`resolve` 仅真正调用方取消 `OBJECT_ABORTED`，插件自身异常仍按原契约
- [ ] 反图仅 `file@...` / `image_path`（转 `file@...`）输入获得当次只读 `ctx.files`（仅查询引用，不随共享 loader 延长）；URL 输入不获额外授权；声明 `"files"` 时始终有完整服务（含 `put` / `download`）且不与临时授权混淆
- [ ] 使用后端时读 `pluginBackends.dir(id)` / `state(id)`
- [ ] `match` 只读 URL，不读配置
- [ ] `npm run typecheck` / `npm test` 通过
- [ ] 旧式 Release 带 `asg-extension.json`、entry、`SHA256SUMS`
- [ ] 静态仓库 V1：根有 `repository.json` 与 `catalog/index.json`；每个包有 `adapter.json`、稳定 `packageSha256`、三个文件的原始字节摘要、非空合法私有 `gateway.yaml`（仅 `search.sources` + `extensions.<id>.mcp_sources`，`adapter_only: true`，manifest `services` 含 `"mcp"`）
- [ ] 已用正式 ASG 验证并从正式能力目录生成非空 `capabilities`；`status` 是业务实测而非结构结果；包内容变化已提升 `version`
- [ ] 发布到 GitHub 前已用本地 `type: local` 仓库跑通 `extensions repo add/update`、`extensions search --repo`、`extensions install local:<id>` 与 Python `discover(..., repository="local")` / `install`
- [ ] 理解当前宿主立即加载与多进程边界：CLI 安装不热加载、已加载版本不热替换、绑定在宿主装配时读取且不写回磁盘/不隐式同步

## 10. 常见错误

| 现象 | 原因 |
| --- | --- |
| V2 字段没生效 | `api_version` 不是 `2` |
| platform 不对 | `fetch_channels[0].id` 不是 `platform:channel` |
| 搜索源展示名/说明不对 | 入口 `engine.displayName` 优先于 `search_engines[].name`；`search_engines[].description` 优先于入口 `description` 与 `manifest.description` |
| 插件在 `search_capabilities` 搜不到或没有说明 | search 未填 `search_engines[].description`、入口 `description` / `aliases` 或 `capabilities` 的 `description` / `aliases` / `examples`；fetch 未填入口 `description` / `aliases` 或可选 `capabilities` 的对象字段；工具只读本地元数据，不访问上游也不自动 `tools/list` |
| fetch 插件加载失败或能力目录没有说明 | 入口 `capabilities` 仍写成旧字符串数组或非法字段；应改为 `{ name, description?, aliases?, examples? }[]`（可省略），`channels[].capabilities` 才用字符串数组 |
| `enabled` / `match` 抛错后抓取没有回退 | 选源中 `enabled` 或 `match` 抛错会中止本次请求（不再当作未接管）；正常未匹配、`enabled` 返回 false 进入原生商业抓取/内置 Web 兜底，显式 `builtin:web`、`web@` 与 `ctx.fetch.page` 直达内置 Web；插件匹配接管后失败不回退内置 Web |
| `data/extensions` 不存在或单个坏包 / 加载器异常 | 扩展目录不存在按无扩展正常处理；单个坏包只隔离该插件；宿主加载器整体异常会使首次 MCP 会话初始化失败（HTTP 500，可重试）与 CLI engines/categories 明确失败 |
| 搜索返回旧网页字段 | 插件仍返回 `url/title/content/engine`；应改为 `SearchCandidate` + `display.items` |
| 旧计费字段无效 | 不要返回 `calls` / `billedCalls` / `estimatedCostUsd` / `billingKnown`；改用 `upstreamCalls` / `usage[]` / `cost`，缺失保留缺项，勿写零 |
| 源错误被当成调用者参数错误 | 插件自报 `invalid_request` 会被归一化为 `invalid_response` → `SEARCH_UPSTREAM`；参数错误只能来自网关入口 |
| 网关配置报旧搜索字段 | 搜索源改为 `gateway.yaml → search.sources.<id>`；旧顶层 `searxng`、`search.routing.searxng_role`、`search.engines` 会被拒绝 |
| 对象读取失败 | 入口没导出 `resolve`、返回了未声明 `type`、`data` 缺失，或 `version` 与请求不一致 |
| 后端目录拿不到 | manifest 没声明 `backends`，`pluginBackends` 为 `undefined` |
| 后端显示已安装但不可用 | 只复制了文件，没写 `backendState`，`enabled` 为 false |
| 安装成功但运行时报缺配置 | 代码还在读 `ctx.settings`，没使用 `ctx.pluginConfig` / `ctx.pluginSecrets` |
| `ctx.cache` 是 `undefined` | 未声明 `services` 含 `"cache"`、在元数据钩子/`match`/`setup` 中访问、`plugin_cache.enabled` 关闭，或运行环境缺少内置 `node:sqlite` |
| `ctx.index` 是 `undefined` | 未声明 `services` 含 `"index"`、`plugin_index.enabled` 为默认的 `false`、embedding 未启用或启动探针失败，或缺少内置 `node:sqlite` / `sqlite-vec` |
| 想把索引相似度当来源分却未设置 `score` | `IndexHit` 可直接作候选返回（不设 `score`，宿主按候选结构读取会剥掉额外的 `similarity`）；只有想把 `similarity` 作为来源分时才显式转换 `{ ...hit, score: similarity }`（并去掉 `similarity`）；`delete` 用 `key ?? ref` |
| `ctx.http` / `ctx.fetch` / `ctx.browser` / `ctx.files` 是 `undefined` | 未在 manifest 声明对应 `services`；`browser` 仅 `browser.enabled` 未开启/未装配池时缺省（启用后的启动/渲染失败是调用错误）；或在元数据钩子/`match`/`setup` 中访问；服务句柄跨调用保存后失效 |
| `ctx.browser.render` 调用失败 | 浏览器已启用但未安装/启动失败或渲染失败；这是调用错误（带稳定错误码），`ctx.browser` 仍存在，可按失败降级 |
| 同源重定向 307/308 后报 `FETCH_NETWORK`（重放） | `ctx.http.request` 使用一次性 `ReadableStream` 请求体且重定向需保留请求体，不可重放；改用可重放 `BodyInit` 或接受跨域/方法改写丢弃请求体 |
| 缓存/索引/文件跨密钥轮换复用失败或串账号 | 未配置 `extensions.<id>.storage_account`，或换账号没换别名；多账户键/索引身份未包含业务用户维度 |
| 缓存 `remember` 被单个等待者取消误伤 / 回调报 `CacheError` | 共享加载使用了某个等待者的 signal（应使用 `sharedSignal`）；或 loader 内外部异步回调未用 `AsyncResource.bind` 保留上下文就调用缓存/服务 |
| 文件读取跨账户、反图读到其它文件或 URL 越权 | `ctx.files.get/openReadStream` 只读自身作用域；反图临时只读仅 `file@...`/`image_path` 输入授权当次引用且不随共享 loader 延长；`fetch.files_route` 返回的 `url` 是公开 `/files/<sha256>` 链接，持 URL 可访问、不按账号鉴权 |
| fetch 插件未及时取消上游请求 | 没把只读 `ctx.signal` 传给自有 HTTP / CLI 请求；宿主仍会在总期限返回 `FETCH_TIMEOUT`，插件应协作释放资源 |
| 对象读取超时被误判为调用方取消 | 只有真正调用方 `signal` 取消才返回 `OBJECT_ABORTED`；宿主总期限是 `OBJECT_TIMEOUT`，`web@` 超时沿用 `FETCH_TIMEOUT` |
| 插件私有 `timeout_ms` 与宿主总期限混淆 | 顶层 `fetch.timeout_ms` 约束整次 `fetch` / `web@` / 第三方对象请求；私有 `timeout_ms` 只是更短的上游超时 |
| 静态仓库安装报 `ADAPTER_CONFIG_INVALID` | 检查包内 `gateway.yaml` 为非空映射且仅有 `search.sources` / `extensions.<id>.mcp_sources`，来源 `type: mcp` + `adapter_only: true`，manifest `services` 含 `mcp`，`bindings` 只覆盖已声明来源且只含 `transport` |
| 安装/更新后当前进程未变化 | 当前宿主已加载版本不热替换；已加载版本的更新或卸载在下一个 Node 宿主进程生效；CLI 安装只写磁盘，不自动重启网关。Python `install` 新装入当前宿主的包才立即可用 |
| 重复安装触发下载或版本变了 | 同源有效安装可离线复用且不隐式升级；只有 `changed=true` 才表示本次写入；发生来源/加载冲突报 `ADAPTER_CONFLICT` |
