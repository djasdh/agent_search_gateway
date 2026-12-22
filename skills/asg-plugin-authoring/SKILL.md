---
name: asg-plugin-authoring
description: 为 agent-search-gateway（asg）编写或发布 V2 插件时使用。适用于：从零生成 V2 插件仓库、编写 asg-extension.json（api_version 2）、打包单文件 ESM（index.mjs）、私有 gateway.yaml 与静态适配器仓库 V1（repository.json、catalog/index.json、adapter.json），以及旧式 v* GitHub Release 与 asg-plugin topic。
---

# 编写 asg 第三方插件（V2）

本 skill 面向 V2 插件开发与静态适配器仓库分发。

> **现行契约只接受 V2 manifest（`asg-extension.json`，`api_version: 2`）。**

## 怎么用

- **新插件 / 发布**：直接读 [`v2skills.md`](v2skills.md)，那里有完整步骤、
  manifest 模板、`FetchProvider` / `EngineProvider`、`setup(ctx)`、配置与密钥、静态适配器仓库 V1 与旧式 Release 发布。
- **仓库分发契约**：生产端目录、摘要与发布顺序见 [`docs/adapter-repository-contract.md`](../../docs/adapter-repository-contract.md)，安装、加载与 Python 调用见 [`docs/adapter-runtime-contract.md`](../../docs/adapter-runtime-contract.md)。生产端 `asg-adapters` 或网关项目尚未发布到 GitHub 时，先用 `type: local` 本地仓库验证。
- **Q&A 与示例**：V2 的 fetch 示例见 [`examples/fetch-plugin.ts`](examples/fetch-plugin.ts)，
  搜索源示例见 [`examples/search-engine.ts`](examples/search-engine.ts)。两个模板均需在 manifest 声明 `services: ["http"]`。
  不再提供 V1 教程或旧版 manifest 入口。

## 关键边界

1. 安装单元是 **extension**，manifest 固定为 `asg-extension.json`，`api_version` 必须为 `2`。
2. 运行期抓取类型统一为 `FetchProvider`。
3. 插件配置、密钥与后端只读 `ctx.pluginConfig` / `ctx.pluginSecrets` / `ctx.pluginBackends`；
   不注入宿主 `settings` / `secrets` / `getSecret`。第三方搜索的 `ctx.config` / `ctx.secrets`
   为空对象，`ctx.logger` 可选；fetch 与对象 `resolve` 不提供 `logger`。第三方 `fetch` 实际调用总能获得只读
   `ctx.signal`（调用方取消与顶层 `fetch.timeout_ms` 整次总期限合并），自有请求/子进程应协作取消；元数据钩子
   （`enabled` / `available` / `capabilities` / `timeoutMs`）与 `setup` 不注入 `signal` 或任何服务，`match(url)`
   只读 URL；`resolve` 的 `signal` 通过 `options` 传入。反图 `runtime.search` 仅在输入为 `file@...` 或 `image_path`
   （网关转为 `file@...`）时获得当次只读 `ctx.files`（仅授权本次查询引用，不随共享缓存 loader 延长）；URL 输入不建立额外文件授权。
   声明 `"files"` 时始终获得完整文件服务并叠加该临时引用。
   - 可选 `services` 元素限 `cache` / `index` / `http` / `fetch` / `browser` / `files`（省略或 `[]` 表示不使用，拒绝重复与未知项）：仅在 `runtime.search` / `fetch.fetch` / 对象 `resolve` 实际调用且已声明、可用时注入对应 `ctx.*`；元数据钩子、`match` 与 `setup` 不注入。各服务独立：`cache` 需 `plugin_cache.enabled`（默认开启）与内置 `node:sqlite`；`index` 需 `plugin_index.enabled=true`（默认关闭）、embedding 启用且启动探针成功、`node:sqlite` 与 `sqlite-vec`；`http` / `fetch` / `files` 声明后沿用现有 fetch 配置；`browser` 需 `browser.enabled` 开启（已装配浏览器池；启用后的启动/渲染失败是调用错误，不会使字段缺省）。未满足时字段缺省，显式调用才建库；网关的 7 天搜索分页快照独立于插件缓存和索引。
   - 服务句柄仅当次调用有效，不得跨调用保存；`cache.remember` 共享 loader 内各服务默认跟随共享任务生命周期（普通调用受请求生命周期与关闭约束），`remember` 的 loader 自身异步逻辑仍使用传入的 `sharedSignal`，等待者各自取消。loader 内由外部上下文触发的异步回调若要继续调用缓存/服务，应在注册时用 `AsyncResource.bind` 保留上下文。
   - 持久缓存、向量索引与文件授权/元数据共用 `manifest.id + 账户` 持久作用域，宿主可用 `extensions.<manifest id>.storage_account` 提供稳定非敏感账户别名（规则见契约 §3.6）。索引 `search` 命中保留 `ref` / `key?` / `version?` / `text` / `range` / `similarity`，可直接作为 `SearchCandidate` 返回（不设 `score`，宿主按候选结构读取会剥掉 `similarity`）；只有要把语义相似度作为来源分时才显式转换为 `score`。`delete` 按 `key ?? ref`。完整 API、HTTP 安全限制（含非重放流式请求体）、文件授权与生命周期见 [`v2skills.md`](v2skills.md) 及契约 §3.6–3.8。
   - `ctx.files` 私有读写仅限自身插件 + 账户作用域；`fetch.files_route` 开启时返回的 `url` 是公开 `/files/<sha256>` 链接（不按账号鉴权，持有 URL 即可访问），关闭路由时没有 `url`。
4. 配置只写 `gateway.yaml → extensions.<manifest id>.config`；密钥只写
   `secrets.yaml → extensions.<manifest id>.<name>`；键都按 manifest id，不是 engineId。
   V1 适配器包根目录另需私有 `gateway.yaml`（非空映射，只允许 `search.sources` 与 `extensions.<id>.mcp_sources`；来源由本包含义，`type: mcp`、`adapter_only: true`，manifest `services` 含 `"mcp"`），随包安装并只在包内命名空间生效。用户主配置可用 `extensions.<id>.bindings.<source>.transport` 完整替换传输，不写回包内文件、不跨进程隐式同步或热替换。
5. 搜索源必填 `capabilities(ctx)` 与 `runtime.search(query, options, ctx)`，`id` 必须是
   `${group}:${name}`，`runtime.kind` 只允许 `search` / `reverse_image`；`SourceCapability` 的
   `description` / `aliases` / `examples` 供本地能力目录发现（`aliases` 仅发现，不参与类别路由）；`options` 为
   `categories` / `recallLimit?` / `signal` / `language?` / `safesearch?`，没有 `routing()` / `runtime.plan()`。
   成功返回 `results` 为 `SearchCandidate[]`（不再返回旧网页字段），展示放可选 `display.items`
   并按 `results` 原始下标对齐，仅用于渲染。成功/失败结果均可带可选 `billing`：
   `upstreamCalls?` / `usage?[] { unit, amount }` / `cost? { currency, amount, estimated }`；
   缺项不等于零，旧计费字段不被解释为已知用量，非法项由网关记录诊断而不丢弃合法候选。
   插件只报告错误事实，网关统一分类（13 类标准类别，公开码 `SEARCH_INVALID` / `SEARCH_AUTH_REQUIRED` /
   `SEARCH_TIMEOUT` / `SEARCH_UPSTREAM`）；自报 `invalid_request` 不冒充调用者错误，非法候选/畸形响应为
   `invalid_response` → `SEARCH_UPSTREAM`。插件自身只返回当次结果；逐源配额、轮换游标及明确耗尽/限流等待由网关 `SourceState` 统一管理（默认持久化于 `<root>/data/source-state.sqlite`，可切宿主内存），插件不读写该状态；配置与分发见 `docs/usage.md`。
   `manifest.search_engines` 可选且仅用于展示；外部元数据只写 `requiresV2`
   （限 `secret:<name>` 或 `config:extensions.<manifest id>.config.<path>`）与
   `enabledPathV2`（指向 `extensions.<manifest id>.config.<path>`），加载时归一化为
   `requires` / `enabledPath`。网关自身搜索源实例（SearXNG、MCP HTTP/stdio）在
   `gateway.yaml → search.sources.<id>` 显式配置；旧顶层 `searxng` 与
   `search.routing.searxng_role` 等旧入口启动即拒绝。
6. fetch provider 身份统一使用 `manifest.id` / `id`。普通 URL 平台插件匹配优先，可用 `source` 指定优先插件；`enabled` / `match` 抛错中止选源。插件接管后失败只尝试其他匹配插件，不回退原生商业抓取或内置 Web；回退成功只汇总 `errorCounts`，全部失败才列出详情。未匹配普通 URL 依次尝试启用的原生商业抓取源 `native:tavily` / `native:firecrawl`，最后由内置 Web 兜底；显式 native 优先（未知/禁用/不可用报 `FETCH_SOURCE_INVALID`，不回退），显式 `builtin:web`、`web@` 与 `ctx.fetch.page` 直达内置 Web。禁用原生源在能力发现中隐藏，缺凭据或配额耗尽/冷却时暂不可用；原生成功不写 Web 缓存，配置见 `docs/usage.md`。入口 `capabilities` 可省略，元素为 `{ name, description?, aliases?, examples? }`，供本地 `search_capabilities` 发现，内部 `channels[].capabilities` 仍为字符串数组。所有插件/原生/Web 尝试共用取消与 `fetch.timeout_ms` 总期限（原生源自身 `timeout_ms` 默认 5000 ms），宿主超时或调用方取消返回 `FETCH_TIMEOUT`。对象读取宿主超时返回 `OBJECT_TIMEOUT`（`web@` 为 `FETCH_TIMEOUT`），`resolve` 仅真正调用方取消返回 `OBJECT_ABORTED`。
7. `manifest.objects` 可声明业务对象；非空时入口导出 `resolve(address, { version?, signal }, ctx)`（`provides` 可为 `[]`），`type`/`schema` 必填且 `type` 插件内唯一，`schema` 仅作发现元数据（不走 `config_schema` 校验，当前不用于校验或 Catalog/CLI 展示）。对象按 `manifest.id@address` 寻址，网关保留 `web` / `file`；失败不转交、不猜测；插件自身异常仍按原契约透传 `code` 或 `OBJECT_RESOLVE_FAILED`。
8. 扩展目录 `data/extensions` 不存在按无扩展正常处理；单个坏包只记录该插件加载错误并隔离，不影响其它插件与装配；宿主加载器整体异常（非单包错误）会使首次 MCP 会话初始化失败（HTTP 500，可重试）与 CLI engines/categories 明确失败，而不是服务器启动失败。
9. V1 静态仓库安装由网关 `asg extensions repo ...`/`install [repo:]adapterId` 或 Python `discover(repository=...)`/`install(target)` 消费；生产端必须在正式 ASG 验证后发布 `repository.json`、`catalog/index.json` 与每个 `adapters/<id>/`，包变化必须提升 `version`。不要再向旧 Release 资产加入易变信息。`status`（`passed`/`partial`/`failed`/`untested`）是业务实测，不是结构校验结果。

## 交付前

按 [`v2skills.md`](v2skills.md) 第 9 节的检查清单逐项确认（含静态仓库 V1 和本地仓库验证）。
