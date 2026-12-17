# V2 插件开发指南

本文只讲现行 V2 插件契约（`api_version: 2`）。

## 0. 契约边界

- 只接受 V2 manifest：`asg-extension.json`，`api_version: 2`；目录名必须等于 `manifest.id`。
- 插件私有配置写入 `gateway.yaml → extensions.<manifest id>.config`，密钥写入
  `secrets.yaml → extensions.<manifest id>.<name>`；配置键、密钥键都按 manifest id，不是 engineId。
- `search_engines` 可选，仅用于展示；运行时以入口导出的 `engine` 为准。
- `objects` 可选声明业务对象；非空时入口需导出 `resolve(address, { version?, signal }, ctx)`，`provides` 可为 `[]`；对象按 `manifest.id@address` 寻址。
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
        "type": "number",
        "default": 15000,
        "description": "单次请求超时"
      }
    }
  }
}
```

规则：

- 文件名是 `asg-extension.json`；`api_version` 必须是 `2`。
- `version` 必须等于 Release tag 去掉 `v`。
- `fetch_channels[].id` 必须是 `platform:channel`；同一个扩展用同一个 platform 前缀。
- `search_engines` 可省略；声明时仅用于展示，`id` 只能是 `gateway.search:<name>` 或
  `gateway.reverse_image:<name>`。
- `objects` 可省略；非空时 `manifest.id` 不能是 `web` / `file`，`type` 必填且插件内唯一，`schema` 必填且仅作发现元数据（不走 `config_schema` 校验；数组类型须声明 `items`；当前不用于 Catalog/CLI 展示），入口需导出 `resolve`。
- `backends[].id` / `aliases` 只描述身份，不写下载地址或版本。
- 本版本不做严格字段校验，未知字段会被忽略；当前解析器实际强制校验范围见 `docs/extension-v2-contract.md` 2.7 节，上面列出的格式、唯一性等属于作者规范约束，当前不阻断加载。

---

## 3. 运行期上下文

fetch 和 search 插件只获得自身信息：

```ts
ctx.pluginConfig?: Readonly<Record<string, unknown>>;
ctx.pluginSecrets?: Record<string, string>;
ctx.pluginBackends?: PluginBackends;
```

- `pluginConfig` / `pluginSecrets` 分别来自 `extensions.<manifest id>.config` 与
  `extensions.<manifest id>.<name>`（按 manifest id，不是 engineId）。
- 不注入宿主 `settings` / `secrets` / `getSecret`。第三方搜索插件的 `ctx.config` /
  `ctx.secrets` 为空对象，`ctx.logger` 可选；fetch 不提供 `logger`，上下文只含上述三个字段。
- 反图搜索需要读取 `file@...` 时使用 `ctx.files`，该能力仅对本次请求有效。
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

---

## 4. 实现 fetch

入口导出的 `fetch` 对象形状是 **`FetchProvider`**。

```js
export const fetch = {
  // 只判断 URL，不读配置，不抛业务错误。
  match(url) {
    return url.hostname === "example.com";
  },

  // 统一开关。
  enabled(ctx) {
    return ctx.pluginConfig?.enabled !== false;
  },

  // 维护面可用性；不参与 find。
  available(ctx) {
    return ctx.pluginBackends?.state("example-cli")?.installed === true;
  },

  async fetch(url, ctx) {
    const dir = ctx.pluginBackends.dir("example-cli");
    const timeout = Number(ctx.pluginConfig?.timeout_ms ?? 15000);

    // 用 dir 里的 CLI / 资源完成抓取。
    // 返回 { ok: true, bytes } 或 { ok: true, html }。
    return {
      ok: true,
      contentType: "text/html",
      bytes: Buffer.from(`<html><body>${dir}:${url.href}:${timeout}</body></html>`),
    };
  },

  // 可选：静态通道元数据；manifest 的 fetch_channels 只做展示与 platform 派生。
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

V2 manifest 不写 `platform` 字段。

插件已接管该 URL 后，失败结果（包括 HTTP 403 / 429）直接返回，不再回退通用抓取或升级浏览器渲染；
插件结果也不写入通用抓取缓存。只有未匹配或 `enabled(ctx)` 返回 false 时才走通用抓取链路。

---

## 5. 实现 search

```js
export const engine = {
  id: "gateway.search:example",
  group: "gateway.search",
  name: "example",
  displayName: "Example Search",

  // 必填：类别与召回能力直接声明，字段用 camelCase，没有 options 字段。
  capabilities(ctx) {
    return [
      {
        category: "example",
        own: true,
        requiresQuery: true,
        recall: { mode: "count", defaultLimit: 10, maxLimit: 50 },
      },
      {
        category: "example_hot",
        own: true,
        requiresQuery: false,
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

    // 统一签名；options 只有 categories / recallLimit? / signal，没有 limit / hot / timeoutMs。
    async search(query, options, ctx) {
      // 搜索端可使用可选的 ctx.logger；fetch 上下文没有 logger。
      ctx.logger?.info("example search");
      const timeout = Number(ctx.pluginConfig?.timeout_ms ?? 15000);
      const hot = options.categories.some(
        (item) => item.trim().toLowerCase() === "example_hot",
      );
      const limit = options.recallLimit ?? 10;

      // 成功返回 { ok: true, results, latencyMs, display? } 或
      // { ok: false, error: { kind, message }, latencyMs }。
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
`search(query, options, ctx)`：`query` 是图片 URL 或 `file@...` 引用；需要本地图片时用
`ctx.files.get(ref)` 同步取得 `{ ref, name, contentType, size }`，用 `ctx.files.openReadStream(ref)` 读流；
`ctx.files` 仅对本次请求有效。

成功返回的 `results` 必须是 `SearchCandidate[]`，不再使用旧网页数据项（`url` / `title` / `content` /
`engine`）；展示字段只能放可选的 `display`（`items` 按 `results` 原始下标对齐），仅用于渲染，不参与
身份、去重、排序或 `engine_boost`。既有搜索入口接口保持不变。

`manifest.search_engines` 可选，仅用于展示：按 `id` 匹配入口 `engine` 补展示名；运行时仍以入口
`engine.id` 为准。
CLI 类别覆盖只能绑定 `capabilities(ctx)` 实际声明的类别，不会补造未声明类别。

### 5.1 可选：对象声明与 resolve

manifest 可声明 `objects`；非空时入口导出 `resolve`（不要求 `provides` 含 search/fetch，`provides` 可为 `[]`）：

```json
{
  "objects": [
    {
      "type": "example.item",
      "description": "示例业务对象",
      "ref_syntax": "example-plugin@item=123",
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
  // ctx 只含 pluginConfig / pluginSecrets / pluginBackends；address 原样传入。
  // type 必须在 manifest.objects 中声明，data 必须存在；抛出异常即失败，不回退其它读取。
  return { type: "example.item", data: { id: address }, version: "1" };
}
```

- `type`、`schema` 必填，`type` 插件内唯一；`schema` 仅作发现元数据，不走 `config_schema` 校验，数组类型须声明 `items`，当前不用于 Catalog/CLI 展示。
- 网关保留 `web` / `file` 对象命名空间，声明 `objects` 的 `manifest.id` 不能是 `web` / `file`。
- 返回 `{ type, data, version? }`；请求了 `version` 时返回版本必须一致，否则 `OBJECT_VERSION_MISMATCH`。失败不转交 URL 抓取或其它插件，网关不猜测地址类型。
- `address` 不能包含 NUL（`\u0000`），否则返回 `OBJECT_INVALID_REF`；插件抛错可带非空字符串 `code`（建议 `OBJECT_*` 形式，如 `OBJECT_DENIED` / `OBJECT_DISABLED`）并去除首尾空白后作为失败码透传，否则返回 `OBJECT_RESOLVE_FAILED`。仅调用方 `signal` 中止返回 `OBJECT_ABORTED`，插件内部超时/中止错误不会伪装成调用方取消。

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
`ctx.pluginSecrets`；搜索端可选使用 `ctx.logger`，fetch 不提供 `logger`。配置与密钥不写进
`gateway.yaml` 顶层。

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

Release 只带 V2 manifest；`asg-extension.json` 缺失时安装会失败。

---

## 9. 检查清单

- [ ] `asg-extension.json` 的 `api_version` 是 `2`
- [ ] `version` 与 Release tag 一致
- [ ] `entry` 是单个 `.mjs` / `.js` 文件，不含路径
- [ ] `provides` 与入口导出一致
- [ ] `fetch_channels[].id` 是 `platform:channel`，platform 前缀一致
- [ ] `search_engines` 可选、仅展示；声明时 `id` 是 `gateway.search:*` / `gateway.reverse_image:*`
- [ ] 声明 `backends` 时导出了 `setup(ctx)`
- [ ] setup 幂等，`install` / `status` / `uninstall` 都能重复跑
- [ ] setup 只写 `ctx.paths.backendDir(id)` / `tempDir`
- [ ] 搜索返回 `results` 为 `SearchCandidate[]`（不再返回旧网页字段），展示信息放可选 `display.items` 且按 `results` 原始下标对齐
- [ ] 声明 `objects` 时 `type` 唯一、`schema` 按规则声明且不走 `config_schema` 校验，入口导出 `resolve`；`manifest.id` 不为 `web` / `file`
- [ ] `engine` 必填 `capabilities(ctx)` 与 `runtime.search`，`id` 为 `${group}:${name}`，`runtime.kind` 只允许 `search` / `reverse_image`
- [ ] 没有 `routing()` / `runtime.plan()`；`options` 只用 `categories` / `recallLimit` / `signal`
- [ ] 外部元数据只写 `requiresV2`（限 `secret:<name>` 或 `config:extensions.<manifest id>.config.<path>`）/ `enabledPathV2`（指向 `extensions.<manifest id>.config.<path>`）
- [ ] 运行期只用 `pluginConfig` / `pluginSecrets` / `pluginBackends`，配置、密钥按 manifest id 注入
- [ ] 第三方搜索 `ctx.config` / `ctx.secrets` 为空对象，搜索端 `ctx.logger` 可选；fetch 与对象 `resolve` 无 `logger`
- [ ] 反图需要本地图片时用 `ctx.files`，且只用于当次请求
- [ ] 使用后端时读 `pluginBackends.dir(id)` / `state(id)`
- [ ] `match` 只读 URL，不读配置
- [ ] `npm run typecheck` / `npm test` 通过
- [ ] Release 带 `asg-extension.json`、entry、`SHA256SUMS`

## 10. 常见错误

| 现象 | 原因 |
| --- | --- |
| V2 字段没生效 | `api_version` 不是 `2` |
| platform 不对 | `fetch_channels[0].id` 不是 `platform:channel` |
| 搜索源展示名不对 | 入口 `engine.displayName` 优先于 `search_engines[].name` |
| 搜索返回旧网页字段 | 插件仍返回 `url/title/content/engine`；应改为 `SearchCandidate` + `display.items` |
| 对象读取失败 | 入口没导出 `resolve`、返回了未声明 `type`、`data` 缺失，或 `version` 与请求不一致 |
| 后端目录拿不到 | manifest 没声明 `backends`，`pluginBackends` 为 `undefined` |
| 后端显示已安装但不可用 | 只复制了文件，没写 `backendState`，`enabled` 为 false |
| 安装成功但运行时报缺配置 | 代码还在读 `ctx.settings`，没使用 `ctx.pluginConfig` / `ctx.pluginSecrets` |
