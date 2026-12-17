# 搜索性能观测与测试设施（`bench/`）

本目录实现《搜索源组件化、网关调度与性能测试基础设施需求规格说明书》第 7 节（T-01～T-09）的
测试设施：复用正式配置/启动路径，采集 `SearchMetrics` 增量字段，生成可复现清单、逐请求记录、
机器可读汇总与人工可读报告，并支持单源诊断、5×20 对照组、并发矩阵、基线对比、断点续跑、脱敏与
假源单测。

**不改动 `src/` 与 `package.json`**，不引入新依赖。对既有脚本的改动是把
`scripts/bench-timing.ts` 的查询集提取到 `bench/queries.ts` 共享模块，脚本改为从该模块导入，
避免维护第二套 5×20 数据；同时改为通过 `createRuntimeSearchService` 正式装配，复用完整
settings/secrets（含原生商业源凭据）与正式并发/路由配置，避免手写 deps 丢失新源凭据。

## 1. 与现有资产的关系（对齐而非复制）

| 现有资产 | 本设施的用法 |
|---|---|
| `scripts/bench-timing.ts` | 查询集唯一来源：提取到 `bench/queries.ts`，脚本与测试设施共享；脚本经正式 `createRuntimeSearchService` 装配，原有用法/输出不变 |
| `src/search/service.ts` 的 `SearchMetrics` | 直接作为采集接口（含请求级观测字段），不另建平行类型 |
| `src/search/metrics.ts` | 直接 `import type` 复用 `SourceExecutionMetric` / `CriticalPathMetric` / `RoutePlanMetric` / `computeCriticalPath` |
| `src/search/runtime-service.ts` | 默认工厂直接调用 `createRuntimeSearchService` / `searchServiceDepsFromSettings` 正式装配与凭据解析 |
| `src/engines/source-catalog.ts` | 清单源状态与单源诊断通过正式 `buildSourceCatalog` / `lookupSource` 解析能力、启用/可用与别名 |
| `eval/` | 保留为 §10 质量评测（MCP 端到端 hit-rate/precision/多样性/额度）；本设施不复制评测集或质量指标，报告与对比中明确引用 `eval/run_eval.py`，非空率不替代相关性/时效性评价 |
| `__tests__/helpers/network.ts` | 单测复用 `makeFetchStub`、`delayWithSignal` 等模拟慢响应/超时/断流 |
| `__tests__/helpers/settings.ts` | 单测复用 `makeSettings`、`makeSecrets`、`searchServiceDeps` 构造正式默认配置 |
| `__tests__/helpers/fakes.ts` | 语义降级/本地语料单测复用 `FakeEmbeddingProvider`、`FakeCorpusStore` |
| `__tests__/helpers/fuzz.ts` | 保留公共 fuzz 配置助手，不另建 fuzz/跑分框架 |
| Vitest 原生虚拟计时 | 测试使用 `vi.useFakeTimers()`、`vi.setSystemTime()`、`vi.advanceTimersByTimeAsync()`，不引入自制定时器/假源框架 |
| `__tests__/blackbox/helpers.ts` 与基线脱敏文档 | 脱敏原则对齐：不落密钥/鉴权头/环境变量值，临时路径与耗时脱敏；本设施的清单与报告记录更完整的配置覆盖与观测指标 |

## 2. 文件结构

| 文件 | 职责 |
|---|---|
| `queries.ts` | 从脚本提取的 5×20 查询集、轮次/列轮换、数据摘要、类别键 |
| `types.ts` | 清单/记录/工厂类型；指标类型直接复用生产 `SearchMetrics` 与 `src/search/metrics.ts` |
| `runtime.ts` | `loadSettings`、显式覆盖、扩展加载与注册、语义层初始化、`createRuntimeSearchService` 正式装配；单源诊断复用 `RequestBudget`、来源目录与真实 provider 选项；`SearchRuntimeFactory` 注入接口 |
| `collect.ts` | 从正式 `SearchOutcome` + `SearchMetrics` 生成逐请求记录；直接消费新指标，仅对历史旧打点输入按正式 legacy 口径回退并标注缺失 |
| `stats.ts` | T-09 统计：总体/类别/源/批次分组、R-7 分位数、比率、吞吐量、独立贡献、关键路径汇总 |
| `report.ts` | 人工可读 Markdown 报告（指标口径、分组、关键路径、覆盖项、依赖状态、脱敏说明） |
| `compare.ts` | 基线与候选对比：列出负载/配置/缓存/源可用性差异，阻止把快速空返回解释为性能提升 |
| `artifacts.ts` | `manifest.json` / `checkpoint.json` / `records.jsonl` 读写、原子写入、截断尾行容错 |
| `runner.ts` | 5×20 运行、断点续跑、单源诊断、并发矩阵（2/3/5 槽）与进度回调 |
| `cli.ts` | 独立命令行入口（不改 `package.json`，用 `npx tsx bench/cli.ts` 运行） |
| `README.md` | 本说明 |

## 3. 快速使用

以下命令都在仓库根目录执行；真实联网/商业调用必须由使用者显式执行，自动化测试不访问外网、
不消耗商业额度。

### 3.1 标准 5×20 运行（默认复用本地生效配置）

```bash
# 默认读取 gateway.yaml / secrets.yaml（或 GATEWAY_CONFIG_FILE / GATEWAY_SECRETS_FILE）
npx tsx bench/cli.ts run --out /tmp/opencode/asg-bench-5x20

# 显式覆盖：禁用缓存、网关并发槽=2、隔离临时语料库
npx tsx bench/cli.ts run --out /tmp/opencode/asg-bench-c2 \
  --rounds=20 --cache=disable --concurrency=2 --corpus=temp

# 指定配置文件与密钥文件（工作目录语义仍按当前 cwd；扩展从 cwd/data/extensions 加载）
npx tsx bench/cli.ts run --out /tmp/opencode/asg-bench-run \
  --config=/path/to/gateway.yaml --secrets=/path/to/secrets.yaml

# 显式启用向量/语料（需配置可用 embedding；失败会在清单/报告写明，不静默掩盖）
npx tsx bench/cli.ts run --out /tmp/opencode/asg-bench-vec \
  --embedding=enable --corpus=temp
```

说明：

- 每轮同时提交 5 条请求（提交并发量 = 5），上一轮全部结束后才开始下一轮；轮换提交顺序与
  `scripts/bench-timing.ts` 一致。
- 标准数据集 20 轮 × 5 条 = 100 条唯一查询：每轮 2 条中文通用、2 条英文通用、1 条英文新闻。
- `run`、`matrix` 和 `single` 接受 `--num-results=5 --recall-limit=20`。前者限制最终条数，后者向每个可调源请求候选；缺省采用各源默认行为。清单中的 `recallLimitRequested` 是请求值，源记录中的 `recallLimit` 是解析后的目标，不等同于远端实际返回条数。
- 缓存禁用、启用向量、替换/关闭语料库、调整并发都只能通过显式覆盖完成，并写入清单
  `config.overrides` 与 `parameters`。未传覆盖项时沿用本地生效配置。
- `--cache=disable` 等价于原脚本的 `cache_ttl_ms = -1`（结果缓存每次未命中），不会修改配置文件。

### 3.2 单源诊断（测量边界 `single-source`）

```bash
# 直接调用 SearXNG 引擎（绕过聚合批处理与结果清洗）
npx tsx bench/cli.ts single --source searxng:bing --query "测试查询" --out /tmp/opencode/asg-single

# 直接调用网关侧 provider（经正式注册表与凭据解析）
npx tsx bench/cli.ts single --source gateway.upstream:deepseek --query "测试查询" \
  --out /tmp/opencode/asg-single-deepseek
```

单源模式绕过服务层调度/清洗，因此报告测量边界标为 `single-source`，并标注 `metrics` 缺失；
它复用正式 `loadSettings`、扩展注册、凭据解析与 provider 实现。

### 3.3 并发矩阵（二/三/五并发槽对照）

```bash
npx tsx bench/cli.ts matrix --out /tmp/opencode/asg-bench-matrix \
  --concurrency=2,3,5 --rounds=20 --cache=disable
```

矩阵保持请求集、提交顺序、轮换顺序与其他配置不变，仅显式覆盖 `search.max_concurrent`；每个
并发槽输出到 `<out>/concurrency-<n>/`，根目录生成 `matrix-summary.json` 与
`matrix-report.md`。清单中分别记录：

- `parameters.submitConcurrency`：每轮提交并发量（标准场景为 5）；
- `parameters.gatewayConcurrencyLimit`：本次实际生效的网关并发上限；
- `parameters.gatewayConcurrencyConfigured`：本地配置中原值。

### 3.4 对比与报告

```bash
npx tsx bench/cli.ts compare \
  --baseline /tmp/opencode/asg-bench-c2 \
  --candidate /tmp/opencode/asg-bench-c5 \
  --out /tmp/opencode/asg-bench-compare

# 从 records.jsonl + manifest.json 重新生成 summary.json / report.md
npx tsx bench/cli.ts report --run /tmp/opencode/asg-bench-c2
```

对比结果包含：负载差异（数据集版本/摘要、轮数、提交并发、测量边界）、配置差异（参数与脱敏
有效配置叶节点）、缓存差异（TTL 与命中率）、源可用性/依赖差异，以及总体指标差值。
当候选更快但成功率/实时上游结果率/最终非空率下降，或超时/限流/降级/不完整增加时，会明确警告
**不能解释为性能提升（快速空返回不等于性能提升）**；负载/配置/缓存/源可用性存在差异时判为
不可直接比较，并列出原因。

### 3.5 断点续跑

```bash
# 运行中按 Ctrl-C 或发送 SIGINT/SIGTERM：停止提交新请求，保留已完成记录与检查点：
npx tsx bench/cli.ts run --out /tmp/opencode/asg-bench-run --rounds=20 --cache=disable

# 使用完全相同的参数、配置与工厂续跑剩余请求：
npx tsx bench/cli.ts run --out /tmp/opencode/asg-bench-run --rounds=20 --cache=disable --resume
```

- 每个请求完成后立即追加写入 `records.jsonl` 并原子更新 `checkpoint.json`；
- 续跑前校验数据集摘要、轮数/样本数、脱敏有效配置摘要、并发上限、结果上限、测量边界与工厂 ID，
  不一致直接拒绝，避免混入不可比样本；
- 已完成的 `requestId` 不会重复执行；中断/失败时清单与检查点记录 `missingRequestIds`，报告明确
  列出缺失样本；`records.jsonl` 末尾若因崩溃产生截断残行，读取时容错忽略并在续写前补换行。

## 4. 产物目录

每次运行独立目录（`--out`），包含：

| 文件 | 内容 |
|---|---|
| `manifest.json` | 运行清单：schema 版本、runId、状态、工厂 ID、代码版本（package/gateway/git commit/branch/dirty）、测试时间、数据集版本/摘要/轮数、测量边界、实际参数（提交并发与网关并发上限分别记录）、配置路径与工作目录、脱敏有效配置、配置摘要、显式覆盖项、脱敏策略、启用源与依赖状态（源列表/可选状态、searxng/embedding/corpus/extensions、密钥路径是否配置）、进度与缺失样本 ID、续跑信息 |
| `checkpoint.json` | 断点记录：状态、计划/完成/缺失计数、已完成与缺失请求 ID、最近完成请求、续跑次数、更新时间 |
| `records.jsonl` | 逐请求记录（每行一条 JSON）：请求 ID、查询 ID/摘要/字符数（不存查询正文）、轮次/提交槽位、类别、提交/结束时间、墙钟耗时、成功/错误码、缓存状态、最终条数、满额标记、本地召回、是否发起上游及原因、实时上游有结果、超时/限流/降级/取消/额度耗尽、语义状态、脱敏后的原始 `SearchMetrics` 副本（移除 `query` 但保留主线增量字段）、缺失指标、结构化 `sourceMetrics`（或旧打点回退来源标记）、`criticalPath`（或 legacy 回退标记与缺失项） |
| `summary.json` | 机器可读汇总：样本数、总体/类别/源/批次分组统计、分位数算法、缺失指标、关键路径汇总 |
| `report.md` | 人工可读报告：清单摘要、吞吐、总体/类别/源/批次表格、关键路径、配置覆盖与依赖、脱敏说明 |

### 脱敏策略

- 密钥/鉴权头/环境变量值/完整响应/查询正文与结果正文不落盘；
- 查询只保存 `queryDigest`（SHA-256）与字符数，记录用 `requestId`/`queryId` 关联数据集；
- 配置树按敏感键名（`api_key`/`token`/`secret`/`password`/`authorization`/`cookie` 等）脱敏，
  并擦除常见 `Bearer ...`、URL 凭据、`api_key=...` 等字符串格式；已加载密钥值用于替换错误文案中
  的误泄露；
- 清单的 `secretsConfigured` 只列密钥路径与“已配置/空”布尔值，不写值；
- 请求/响应头如出现由 `sanitizeHeaders` 脱敏；报告不输出完整查询词与结果正文。

## 5. `SearchMetrics` 与正式初始化接入

本设施已直接接入主线生产类型与装配路径：

- **指标类型**：`bench/types.ts` 直接 `import type` `SearchMetrics`（`src/search/service.ts`）与
  `SourceExecutionMetric` / `CriticalPathMetric` / `RoutePlanMetric`（`src/search/metrics.ts`），
  不再维护重复的请求级/源级接口定义；`collect.ts` 直接使用真实 `SearchOutcome`/`SearchParams`/
  `SearchMetrics`，关键路径回退直接调用正式 `computeCriticalPath`。
- **正式初始化**：`bench/runtime.ts` 调用 `createRuntimeSearchService` 创建搜索服务，使用其统一
  的 domain filter、完整 secrets 与 `SearchSettingsDeps` 装配（不手工构造 `SearchSettingsDeps`
  或添加临时类型桥）。完整 secrets 经 `loadSettings` 解析后由正式装配传入 provider 上下文。
- **单源诊断**：通过 `buildSourceCatalog` / `lookupSource` 解析源标识、别名、能力与启用/可用状态；
  provider 调用使用正式 `GatewaySearchOptions`/`GatewayUpstreamOptions` 字段（`category`、
  `categories`、`language`、`safeSearch`、`signal`、`timeoutMs`），并由正式 `RequestBudget` 统一
  管理取消与超时；SearXNG 直连复用 `searchSearxng` 外部取消信号与 `resolveSearxngTimeout`。
- **新/旧指标区分**：
  - 新指标（正式 `SearchMetrics` 含 `sourceMetrics`/`criticalPath` 等字段）直接消费，记录为
    `sourceMetricsOrigin = "metrics"` / `criticalPathOrigin = "metrics"`；
  - 仅在输入为历史旧打点（缺少新增字段的 `SearchMetrics`）时，按正式 `emitMetricsSafe` 的 legacy
    转换规则补出同形 `SourceExecutionMetric[]` 与关键路径，标记 origin 为 `legacy`，并在
    `metricsMissing` / `criticalPathMissing` 中精确列出缺失字段；测试对新旧两条路径分别做精确断言，
    不放宽缺失指标检查。
- **主线后续扩展对接**：若正式启动入口或 `SearchService` 装配再次演进，替换
  `bench/runtime.ts` 中 `createFormalRuntime` 的装配调用，或通过
  `runBenchmark({ factory })` / `runConcurrencyMatrix({ factory })` /
  `runSingleSource({ factory })` 注入自定义 `SearchRuntimeFactory` 即可；`SearchMetrics` 新增字段会被
  `sanitizeMetricsForStorage` 原样保留（仅移除 `query` 并脱敏），无需改报告框架。

## 6. 统计口径（T-09）

- **分位数算法**：排序后的线性插值（R-7 / type 7，与 numpy 默认分位数一致），报告中显式标注；
  样本为空或分母为 0 时标记 `N/A`。
- **接口成功率**：`ok` 请求数 / 已记录（已提交并完成）请求数；
- **实时上游有结果率**：实际发起上游查询且有候选通过清洗的请求数 / 实际发起上游查询的请求数；
  另列未发起上游数量与原因（缓存命中、参数错误、无指标等）；
- **最终非空率**：最终返回至少一条结果的请求数 / 已提交请求数；另列缓存命中与仅本地召回数量；
- **满额率**：最终条数达到本次生效上限（`min(num_results, max_results_cap)`）的请求占比；
- **独立贡献**：按正式去重规则仅由该源提供的候选数；共享候选另列 `sharedCandidates`，不重复
  计为独立贡献；旧打点缺失时显示未知并计入缺失指标；
- **吞吐量**：已完成请求数 / 从首次提交到最后完成的实际墙钟跨度；另列未完成/缺失数量；
- **分组**：总体、类别（normalize 后的 `categories`，空请求归 `general`）、源、批次；分别列出
  样本数、缺失指标、超时、限流、降级/不完整、取消、缓存、语义状态、错误码与分位数；
- **缺失指标**：每条记录与汇总都保留缺失指标列表；不把旧打点回退值当成已测得的主线字段；
- **质量边界**：非空率不等于相关性或新闻时效性；质量评估请使用现有 `eval/run_eval.py`
  （hit-rate/precision/多样性/额度）。比较两次运行时对比报告强制列出负载、配置、缓存与源可用性
  差异，并阻止把引擎失效导致的快速空返回解释为性能提升。

## 7. 单测与假源验证（不访问真实付费 API）

```bash
npx vitest run __tests__/bench-*.test.ts
```

测试资产全部复用现有测试设施与 Vitest 原生虚拟时钟：

- `__tests__/bench-dataset-redact.test.ts`：共享查询集（20 轮 × 5 条唯一、流量配比、轮换顺序、
  摘要稳定、脚本文本不复制数据）与脱敏（配置树/错误文案/鉴权头/密钥路径/指标移除 query）。
- `__tests__/bench-collect-report.test.ts`：通过 `makeFetchStub`/`delayWithSignal`/`makeSettings`/
  `makeSecrets`/`FakeEmbeddingProvider`/`FakeCorpusStore` 在 `vi.useFakeTimers()` 虚拟时钟下模拟
  慢响应、空结果、鉴权失败、限流 429、超时、部分成功、语义失败与取消；验证新指标 `sourceMetrics`/
  `criticalPath` 的源/批次分组、独立贡献、R-7 分位数、关键路径重叠与阻塞源、缺失指标报告、
  分母为 0 的 N/A 口径；并对仅含旧打点的 SearchMetrics 输入精确断言 legacy 回退及缺失项。
- `__tests__/bench-runner.test.ts`：使用真实正式配置加载/启动路径（临时 `gateway.yaml`/
  `secrets.yaml` + 本机 fetch stub），验证 5×20 子集运行、显式覆盖清单、断点中断与续跑去重、
  脱敏（密钥/查询/结果正文不落盘）、单源边界（SearXNG 与 gateway.upstream provider）、2/3/5 并发
  矩阵、基线对比（配置/缓存差异、快速空返回警告）以及重新生成报告。

说明：`bench/cli.ts` 默认正式工厂会在显式执行真实运行时按本地生效配置访问 `searxng.url`/
已启用源；自动化验证与上述单测不执行任何真实付费 API。测量边界默认 `service`（服务层
`createSearchService`）；单源命令为 `single-source`；`mcp`/`cli` 端到端测量可由调用方注入
声明对应边界的 `SearchRuntimeFactory`，现有 MCP 端到端质量评测继续使用 `eval/run.sh`。
