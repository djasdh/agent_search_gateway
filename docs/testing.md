# 网关回归检查

建议使用 Node.js 22.13+，以便实际执行依赖 `node:sqlite` 的缓存和分段索引测试。先用 `npm ci` 安装开发依赖及当前平台的 `sqlite-vec` 二进制；浏览器集成测试需要本机 Playwright Chromium，本机没有浏览器时可运行 `npx playwright install chromium --only-shell` 安装 headless shell（可用 `--dry-run` 预览安装项）。

```sh
npm run check:complexity
npm run check:types
npm test
npm run build
```

`check:complexity` 用 Oxlint 的 `complexity` 规则检查 `src`、`bin`、`bench`、`scripts`、测试、示例和 `skills` 中的 JavaScript / TypeScript。每个函数的圈复杂度上限为 **7**，达到 8 即失败。`check:types` 还会检查基准脚本、测试与示例，不产生构建文件。

示例插件可离线测试：`npm --prefix examples/asg-plugin test`（使用注入的 HTTP stub 与 `Response`，不访问网络）。

## 插件基础设施集成验收

`npm test` 使用临时数据目录、虚构 V2 扩展、本机 HTTP 服务和可控向量响应。向量索引测试实际加载 SQLite 和 `sqlite-vec`；没有相应运行条件时，依赖原生能力的用例会跳过。

| 路径 | 主要测试入口（`__tests__/` 下） |
| --- | --- |
| 三入口授权、元数据与安装隔离、文件读写、取消且不递归 | `extensions/services.test.ts`、`extensions/setup-runner.test.ts`、`plugin-infrastructure.test.ts` |
| 三入口失败诊断脱敏（插件私有密钥、凭据与错误分类） | `extensions/diagnostics.test.ts` |
| 跨 MCP 会话检索、版本与行范围、向量服务降级、独立进程重启 | `plugin-index-runtime.test.ts`、`plugin-index-restart.test.ts` |
| 缓存加载中的索引提交、独立失效、迟到写入 | `plugin-storage-integration.test.ts`、`extensions/vector-index.test.ts` |
| 持久缓存跨进程重启、5 个 MCP 会话共享加载与 TTL 边界、未使用不建库（A-08/C-03） | `plugin-cache-restart.test.ts`、`plugin-cache-runtime.test.ts` |
| Chromium 渲染隔离、逐跳访问控制、资源回收 | `browser-isolated.test.ts`、`extensions/pages.test.ts` |
| 正式调度与单源诊断使用同一批服务 | `bench-plugin-services.test.ts` |

## 无状态搜索与契约测试

当前工作区已包含以下目标验收文件；它们用于核验契约，端到端能力是否完成以实际执行结果为准，不因文件存在而视为已实现：

| 路径（`__tests__/` 下） | 核验内容 |
| --- | --- |
| `settings.test.ts`、`cli/config.test.ts` | 显式 `search.sources`（SearXNG、MCP HTTP/stdio）schema 与归一化；旧顶层 `searxng`、`search.routing.searxng_role`、`search.engines` 等拒绝并指出路径 |
| `stateless-contract.test.ts` | `source-error` 13 类穷尽、状态 100–599、优先级与字段脱敏；`billing` 新字段校验、诊断与当次汇总（零/未知/混合单位币种/重复回包/不跨请求累计） |
| `stateless-errors.test.ts` | T1 历史无关、T2 来源置换、T4 截止与取消、单源/正式/最终 MCP 端口 `isError` 与首码/类别一致 |
| `stateless-ports.test.ts` | 真实 MCP HTTP/stdio 字段映射、三方融合与坏 JSON 不吞结果、双 SearXNG 隔离、零配置零探测、旧配置拒绝、未知源零出站 |
| `stateless-chaos.test.ts` | 连接/正文故障、迟到响应、并发/取消终态、无重复计量与资源清理 |

## 虚拟时钟和 fuzz

`npm test` 包含属性测试。单独执行 `npm run test:fuzz` 时，默认每个属性运行 50 次并打印种子；指定 `--property` 可只运行一组。

```sh
npm run test:fuzz -- --seed 20261218 --runs 100
npm run test:fuzz -- --property cache.stateful --seed 20261218 --runs 100
npm run test:fuzz -- --property index.stateful --seed 20261218 --runs 100
npm run test:fuzz -- --property plugin.http --seed 20261218 --runs 100
```

| 属性 | 验证内容 |
| --- | --- |
| `cache.stateful` | 多等待者共享、取消、过期、覆盖、删除、失败重试和作用域隔离 |
| `index.stateful` | 重复写入不重复嵌入、覆盖、删除、重启复用、账户/插件作用域隔离、失败取消、CRLF 跨行分段与 KNN、模型切换后按保存文本重建 |
| `plugin.http` | 多跳重定向与逐跳故障、整次超时、请求与宿主取消、大小上限、迟到响应释放和计时器清理 |
| `fetch.deadline` | 多跳延迟、挂起、整次超时、调用方取消和迟到响应释放 |
| `search.candidates` | 原始行范围、非法引用、候选身份、多图合并、跨源分数尺度和展示追溯 |
| `search.stateful` | 请求序列与故障模式、预算/超时、终态唯一、无跨请求历史与遗留计时器 |
| `search.connection` | 并发槽、排队与取消、重复出站、终态指标与资源回收 |
| `flaresolverr.stateful` | 共享队列、失败释放及恢复 |
| `network.searxng`、`network.direct`、`network.flaresolverr` | 响应头和响应体的延迟、断流、挂起与错误分类 |

重放失败样例时，指定同一 `--property`、`--seed` 和 fast-check 输出的 `--path`。使用 `fc.commands` 的模型还要传 `--replay-path`，值取自反例中的 `replayPath`。对应环境变量是 `FUZZ_PROPERTY`、`FUZZ_SEED`、`FUZZ_RUNS`、`FUZZ_PATH`、`FUZZ_REPLAY_PATH`。

例如重放 `cache.stateful` 的模型反例：

```sh
npm run test:fuzz -- --property cache.stateful --seed 12345 --runs 100 --path 0:2:2:3:5 --replay-path JAO:F
```

种子：fast-check 失败输出中的 `seed` 是带符号 32 位整数（如 `{ seed: -2, path: "0:0", endOnFailure: true }`）。命令行和环境变量均接受该带符号整数，并兼容历史非负安全整数种子；空值、空白、非整数和不安全整数会被拒绝，`--runs` 必须为正整数。默认随机种子按同一形式打印，可直接用于重放。

使用 `--path` 时会附带 `endOnFailure: true`：从指定反例开始，若仍失败则直接报告，不再收缩；属性已修复时仍会继续执行余下候选。

时序测试沿用 Vitest 的 `vi.useFakeTimers()`、`vi.setSystemTime()` 和 `vi.advanceTimersByTimeAsync()`，结合 `__tests__/helpers/network.ts` 模拟网络。模型在每条命令后核对状态，检查完遗留请求和定时器再恢复真实时钟。真实进程重启与 HTTP/MCP 回环使用临时目录和本机夹具。
