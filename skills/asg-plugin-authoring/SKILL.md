---
name: asg-plugin-authoring
description: 为 agent-search-gateway（asg）编写或发布 V2 插件时使用。适用于：从零生成 V2 插件仓库、编写 asg-extension.json（api_version 2）、打包单文件 ESM（index.mjs），以及配置 v* Release 与 asg-plugin topic。
---

# 编写 asg 第三方插件（V2）

本 skill 面向现行 V2 插件开发。

> **现行契约只接受 V2 manifest（`asg-extension.json`，`api_version: 2`）。**

## 怎么用

- **新插件 / 发布**：直接读 [`v2skills.md`](v2skills.md)，那里有完整步骤、
  manifest 模板、`FetchProvider` / `EngineProvider`、`setup(ctx)`、配置与密钥、CI 发布。
- **Q&A 与示例**：V2 的 fetch 示例见 [`examples/fetch-plugin.ts`](examples/fetch-plugin.ts)，
  搜索源示例见 [`examples/search-engine.ts`](examples/search-engine.ts)。
- **旧 V1 文档**：[`legacy/`](legacy/) 只适用于 0.3.x，0.4.0 起不要再按它新建或发布插件。
  - [`legacy/v1skills.md`](legacy/v1skills.md)：V1 完整指南；
  - [`legacy/references/`](legacy/references/)：V1 manifest / setup / release 等细节。

## 关键边界

1. 安装单元是 **extension**，manifest 固定为 `asg-extension.json`，`api_version` 必须为 `2`。
2. 运行期抓取类型统一为 `FetchProvider`。
3. 插件配置、密钥与后端只读 `ctx.pluginConfig` / `ctx.pluginSecrets` / `ctx.pluginBackends`；
   不注入宿主 `settings` / `secrets` / `getSecret`。第三方搜索的 `ctx.config` / `ctx.secrets`
   为空对象，`ctx.logger` 可选；fetch 不提供 `logger`；反图 `ctx.files` 仅对本次请求有效。
4. 配置只写 `gateway.yaml → extensions.<manifest id>.config`；密钥只写
   `secrets.yaml → extensions.<manifest id>.<name>`；键都按 manifest id，不是 engineId。
5. 搜索源必填 `capabilities(ctx)` 与 `runtime.search(query, options, ctx)`，`id` 必须是
   `${group}:${name}`，`runtime.kind` 只允许 `search` / `reverse_image`；`options` 仅
   `categories` / `recallLimit` / `signal`，没有 `routing()` / `runtime.plan()`。
   `manifest.search_engines` 可选且仅用于展示；外部元数据只写 `requiresV2`
   （限 `secret:<name>` 或 `config:extensions.<manifest id>.config.<path>`）与
   `enabledPathV2`（指向 `extensions.<manifest id>.config.<path>`），加载时归一化为
   `requires` / `enabledPath`。
6. fetch 插件接管后的失败结果直接返回，不再回退通用抓取或升级浏览器渲染。

## 交付前

按 [`v2skills.md`](v2skills.md) 第 9 节的检查清单逐项确认。
