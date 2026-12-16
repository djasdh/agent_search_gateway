# 搜索源组件化改造：实现前黑盒基线与脱敏记录

- 原始 HEAD：`4560a3eb22da7b40561d5d1b3a1eb716270107da`
- 采集时间：2026-12-16（实现前，生产代码未改动）
- 需求文档：`docs/search-source-requirements.md`（本会话先前产出，纳入基线提交）
- 基线提交同时保留本会话先前的 `scripts/bench-timing.ts` 与 `src/search/service.ts` 打点改动（未丢弃、未再扩写）。
- 采集环境：Linux，Node v26.15.0，vitest 4.1.11；所有外部依赖用本机 loopback 模拟，无真实商业密钥/付费请求。

## 1. 黑盒入口与夹具

测试通过**真实外部入口**执行，不直接调用内部业务模块：

1. 启动真实网关进程：`node node_modules/tsx/dist/cli.mjs src/index.ts`，临时工作目录中的
   `gateway.yaml` / `secrets.yaml` 通过正式加载链读取；MCP HTTP 请求走真实 `/mcp`
   握手与 `tools/call`。
2. 启动真实 CLI 进程：`node node_modules/tsx/dist/cli.mjs src/cli/asg.ts --root <tmp> --json ...`。
3. 插件夹具：`__tests__/blackbox/fixtures/bb-search/`（V2 `asg-extension.json` +
   `index.mjs`），声明 `gateway.search:bbdemo`、路由类别 `bbdemo` / `bbdemo_hot`、
   `requires: ["secret:token"]`，并只输出配置前缀与密钥是否可见（不输出密钥值）。
4. 外部协议观察：本机 loopback 上的模拟 SearXNG，记录 `/config`、`/search` 的方法、
   路径与查询参数。

测试文件：`__tests__/blackbox/gateway-blackbox.test.ts`，公共设施
`__tests__/blackbox/helpers.ts`。

## 2. 脱敏基线记录

机器可读基线：`__tests__/blackbox/baseline.json`。只保存协议字段与渲染文本；
临时目录替换为 `<ROOT>`，端口替换为 `<PORT>` / `<SEARXNG_PORT>`，耗时替换为 `<MS>`；
不保存 `secrets.yaml` 内容、鉴权头或环境变量值。夹具里的 token 是本地测试假值，
输出仅记录 `secret=present`。

固定场景：

| 场景 | 原始行为摘要 |
|---|---|
| `mcp.general` | general 查询经 `/config` + `/search` 返回 searxng 候选与 markdown |
| `mcp.plugin.category` | `categories=bbdemo` 直连插件，SearXNG 请求增量 0；收到查询/limit/配置前缀/密钥存在标记 |
| `mcp.plugin.hot` | `categories=bbdemo_hot` 空 query 命中 hot 计划，直连插件，SearXNG 增量 0 |
| `mcp.explicit.engines.images` | 显式 `engines=exaapi` + `categories=images` 转发 SearXNG 且保留参数 |
| `mcp.unknown.category` | 未知类别照常搜索并在结果末尾追加未声明提示（非错误） |
| `cli.engines.list.plugin` | CLI 从 V2 插件加载记录：enabled/available/routing/requires 与运行期一致 |
| `cli.config.validate` | CLI 校验 V2 插件配置通过（`valid: true`） |

## 3. 实现前运行证据

命令（原始 HEAD + 基线文件，生产代码未改）：

```text
BLACKBOX_UPDATE_BASELINE=1 npx vitest run __tests__/blackbox/gateway-blackbox.test.ts
npx vitest run __tests__/blackbox/gateway-blackbox.test.ts
```

结果：`Test Files 1 passed (1) / Tests 7 passed (7)`，连续两次普通模式对比基线均通过。
完整输出见 `docs/baselines/search-source-blackbox-pre-implementation.txt`。

## 4. 后续重放

实现完成后运行同一命令（不设置 `BLACKBOX_UPDATE_BASELINE`）即可重放并与
`baseline.json` 逐项比较，保证插件视角与原有外部协议一致；新增能力的黑盒验收测试
另行补充，不覆盖本基线。
