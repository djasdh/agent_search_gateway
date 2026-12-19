# 更新日志

## 未发布

- 修复 [#6](https://github.com/djasdh/agent_search_gateway/issues/6)：`asg serve` 的就绪数包含未配置健康检查的服务。可选服务超时后主动停止不再误报崩溃，启动失败只记录一次降级；整栈停止时各服务共享宽限期。
- 修复 [#9](https://github.com/djasdh/agent_search_gateway/issues/9)：自更新和回滚通过当前安装根的 CLI 重启服务，核对运行版本，避免把旧进程的健康响应当成更新成功。
- 多安装根首次升级时，执行更新的仍是旧版脚本。若同机另一个安装根已注册系统服务，可在待更新的安装根执行 `node data/current/scripts/self-update/cli.mjs --no-restart`，再执行 `node bin/asg.mjs restart`，核对该根端口 `/health` 的 `gateway.version`。手动重启不会触发更新器的自动健康检查与回滚。

## 0.6.0 — 2026-12-19

**升级前请迁移 `gateway.yaml` 和第三方扩展。** 本版移除旧配置和隐式回退，建议先备份现有配置，再对照 [0.6.0 配置示例](https://github.com/djasdh/agent_search_gateway/blob/v0.6.0/gateway.yaml.example) 迁移。

### 搜索与能力发现

- 搜索按请求独立调度。限流、额度耗尽和鉴权错误只影响当次请求；核心不再自动保存或召回历史结果。
- `search.sources` 支持多个本地或远程 SearXNG 实例，以及 Streamable HTTP、stdio 上游 MCP 搜索工具。MCP 通过显式字段映射读取 `structuredContent`。各源共用候选校验、去重、融合与重排，支持可选的调用量和费用元数据。
- 新增 MCP 工具 `search_capabilities`。通过 `tool` 筛选搜索或抓取能力，支持 Fuse.js 模糊匹配、精确匹配、限时正则和空查询枚举。例如 `{"tool":"fetch","query":"pdf","match":"exact"}`。发现过程不调用上游。

### 对象、扩展与抓取

- 统一搜索候选和 `插件ID@地址` 对象引用，支持版本与分段。V2 扩展可声明对象读取及按授权使用缓存、分段索引、HTTP、页面抓取、浏览器和文件服务。索引默认关闭。
- 抓取在查缓存前只选一次来源。匹配异常或已接管插件调用失败时明确报错；正常未命中仍走通用抓取。文件元数据写入失败不再返回无效链接。
- 单个坏扩展独立隔离。扩展目录等宿主级加载错误会使 MCP 初始化返回 HTTP 500，修复后可重试；CLI `engines` 和 `categories` 同步报告失败。

### 从 0.5.1 迁移

1. 将顶层 `searxng` 移入 `search.sources.<实例ID>`，补上 `type: searxng`。删除 `search.routing.searxng_role`，改用类别路由配置角色。具名引擎写作 `实例ID:引擎名`。不使用 SearXNG 可省略该实例，网关不再隐式探测本机服务。

   ```yaml
   search:
     sources:
       local:
         type: searxng
         url: http://127.0.0.1:8888
         timeout_ms: 5000
   ```

2. 移除 `search.cache_ttl_ms`、`search.cache_max_entries` 和顶层 `corpus`。有持久化需求的扩展显式申请缓存或索引服务。
3. 扩展使用 `asg-extension.json`、`api_version: 2`。抓取来源以 `id` 标识，能力从字符串数组改为对象数组，例如 `[{"name":"article"}]`。搜索适配器按统一候选协议返回 `ref` 和文本。

详见 [网关协议](https://github.com/djasdh/agent_search_gateway/blob/v0.6.0/docs/gateway-protocol.md) 和 [V2 扩展契约](https://github.com/djasdh/agent_search_gateway/blob/v0.6.0/docs/extension-v2-contract.md)。
