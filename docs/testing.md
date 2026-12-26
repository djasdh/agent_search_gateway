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

## 搜索与源状态契约及真实端口测试

`npm test` 收集以下用例；正式搜索链路为：MCP `search` 工具 → 正式搜索服务 → 请求计划与源目录（`search.sources.<id>` 显式实例 + V2 扩展源 + 内置 provider）→ 调度器 → 单源执行器（预算/取消/并发/超时、结果校验清洗、错误归一化、用量归一化）→ 融合/重排/交付 → MCP 结果（`isError`、首段公开码、展示文本）。核心搜索执行模块不导入具体适配器、不按供应商身份分支。显式翻页从 `search-results.sqlite` 读取，测试覆盖网关重启、过期和不重复请求上游。逐源配额、轮换游标与明确耗尽/限流等待由 `src/sources/state.ts` 的 `SourceState` 管理（默认持久化 `<root>/data/source-state.sqlite`，可切宿主内存；配置与语义见[使用指南](usage.md)）。测试从正式设置加载、扩展加载、搜索工厂与 MCP 回环入口发起，核对真实上游收到的请求/参数/次数、`metricsSink` 的源级终态与用量/计数，以及真实 MCP Client 收到的 `isError`、公开码、原因与候选。

| 路径（`__tests__/` 下） | 核验内容 |
| --- | --- |
| `settings.test.ts`、`cli/config.test.ts` | 显式 `search.sources`（SearXNG、MCP HTTP/stdio）schema 与 `env:` 归一化；旧顶层 `searxng`、`search.routing.searxng_role`、`search.engines` 等拒绝并指出路径 |
| `stateless-architecture.test.ts` | 用 TypeScript AST 检查执行、调度、计划、交付、融合、重排、用量等 14 个核心模块不得导入适配器、按供应商身份命名/判断或持有隐藏跨请求状态；另有合成反例证明规则能识别违规、忽略注释与纯展示文本；显式源状态由 `src/sources/state.ts` 独立管理 |
| `stateless-contract.test.ts` | `source-error` 13 类穷尽、状态 100–599、判定优先级、脱敏字段边界；`billing` 字段校验、诊断、按单位/币种/实报估算口径分组、零与未知区分、覆盖范围与当次观测不跨请求累计（源配额用量由 `SourceState` 单独管理） |
| `stateless-errors.test.ts` | 错误真值表与来源置换、截止边界与头后取消隔离、单源与正式搜索错误码一致、最终 MCP `isError`/首码/类别/提示；显式源配额/轮换状态不混入当次错误判定 |
| `stateless-billing.test.ts` | T5 真实搜索端口三源并行（合法计费、失败带费、未知）、非法计费只留诊断且候选照常交付、metricsSink 缺失/抛错不影响结果且只调用一次、超时后迟到计费不入账 |
| `stateless-chaos.test.ts` | T1 变体、T4 并发取消与迟到放行；G5 合法两两组合（SearXNG/V2 插件 × 响应类 × 角色 × 取消阶段）；正文超限默认 5 MiB 与 `fetch.max_bytes`；收尾无遗留计时器/fetch/门控 |
| `stateless-ports.test.ts` | 真实 MCP HTTP/stdio 字段映射与工具 `isError` 穿透最终 MCP 端口；SearXNG + MCP + V2 插件三方融合（A/B/C、B/C/D、C/D/E 五个唯一命中、C 三源贡献；坏 JSON 保留其余四个结果并标记不完整）；双 SearXNG 实例按 ID 隔离不串地址；仅配置 MCP 时启动/健康检查/搜索零 SearXNG 探测；旧配置拒绝；未知源 ID 零出站并返回 `SEARCH_INVALID` |
| `stateless-ports-permutations.test.ts` | 三方置换：SearXNG HTTP、MCP HTTP、V2 插件固定为同角色常驻源；穷尽成功/401/504 的 6 种分配与 503/401/504 全失败的 6 种分配；正式搜索服务与最终 MCP 客户端各跑一遍，核对每个真实适配器出站、源级状态/分类、部分失败保留成功候选并标不完整、全失败公开码与逐源原因 |
| `mcp-credentials.test.ts` | 凭据只由配置加载器解析一次：HTTP header 与 stdio 子进程实际收到字面解析结果 `env:ASG_FIXTURE_2`，传输层不再次读取宿主同名环境变量，宿主密钥值不泄漏到请求头或子进程环境 |
| `stateless-health.test.ts` | 显式启用 FlareSolverr（含默认地址）必须真实探测；无搜索源时不得探测 SearXNG |
| `source-state.test.ts`、`source-state-concurrency.test.ts` | 源状态 SQLite 跨连接/跨进程事务、并发预留与结算、轮换游标隔离、UTC 日/月周期重置与 `once`、本地预算重置和耗尽等待分离、默认 86400 秒 `retry_interval`、宿主内存模式与关闭行为 |
| `source-distribution.test.ts`、`source-policy.test.ts` | 固定顺序/严格轮转/等概率无偏随机排列；厂商默认额度与单次预扣声明、配置覆盖与同厂商搜索/抓取共享预算、密钥账户哈希与用量/错误反馈提取 |
| `settings-quota-distribution.test.ts` | `search.routing.distribution` / `fetch.distribution` 默认值与取值校验、`source_state.persistent` 默认 true、逐源 `quota` 字段与严格拒绝、搜索/抓取共享配额单边继承与冲突拒绝、`fetch.tavily` / `fetch.firecrawl` 默认关闭与 `timeout_ms` 5000、`gateway.yaml.example` 可直接加载 |
| `search-pagination.test.ts`、`page-store.test.ts`、`python-pagination.test.ts` | 搜索分页快照按搜索 ID 与固定页宽读取、7 天 TTL 与跨进程/重启、显式翻页不重复请求上游、省略 `page` 执行新搜索；Python 按需跨页、`break` 不预读、显式 `page` 只读该页 |
| `fetch-native-providers.test.ts`、`fetch-native-routing.test.ts`、`fetch-native-routing-service.test.ts` | 原生商业抓取配置/协议（Tavily Extract、Firecrawl Scrape）、凭据复用、候选过滤与分布、显式 native 校验、插件优先与回退链、取消/总期限、成功 `errorCounts` 与全败详细汇总、共享配额结算 |
| `source-gateway-e2e.test.ts` | 真实 CLI/Python 与 stdio/HTTP MCP 跨进程：严格轮询、顺序打满、逐源 `once` 配额持久化与耗尽跳过；本地协议模拟 Tavily/Firecrawl 目录发现、搜索/抓取共享预算与内置 Web 兜底 |

真实端口测试使用临时目录、随机回环端口、真实 MCP stdio 子进程与虚构凭据，不访问公网、不占固定端口、不产生真实扣费；夹具只编排原始线格式（SearXNG JSON 响应、MCP HTTP/stdio 工具结果），不替换 `runtime.search`、调度、校验或重排，也不模拟供应商余额/健康状态机。G5 覆盖已声明维度的合法两两组合而非任意三元竞态；三方置换用 401/503/504 直接响应，不等待真实超时。

复现命令（需可写的临时目录；`TMPDIR` 可按环境调整）：

```sh
export TMPDIR="$HOME/.cache" NODE_DISABLE_COMPILE_CACHE=1

# 真实端口：MCP HTTP/stdio、三方融合、双实例、三方置换、MCP 凭据
npm test -- --no-cache --maxWorkers=2 __tests__/stateless-ports.test.ts __tests__/stateless-ports-permutations.test.ts __tests__/mcp-credentials.test.ts

# 架构边界、纯函数契约、错误/用量/混沌、健康探测与配置校验
npm test -- --no-cache --maxWorkers=2 __tests__/stateless-architecture.test.ts __tests__/stateless-contract.test.ts __tests__/stateless-errors.test.ts __tests__/stateless-billing.test.ts __tests__/stateless-chaos.test.ts __tests__/stateless-health.test.ts __tests__/settings.test.ts

# 属性回归
npm run test:fuzz -- --property search.stateful --seed 20261218 --runs 30
npm run test:fuzz -- --property search.connection --seed 20261218 --runs 30
```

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
| `search.stateful` | 请求序列与故障模式、预算/超时、终态唯一、请求内无隐藏历史残留与遗留计时器（显式源配额/游标跨请求状态由 `SourceState` 测试覆盖） |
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
