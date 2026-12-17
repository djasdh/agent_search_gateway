# ASG-051 实施前基线：numResults 与源召回耦合现状

- 基线提交：`7395f6ed388572a7eb072b991104ce8171907aed`（`asg051-baseline` 分支，实施前）
- 采集时间：2026-12-17
- 环境：Linux，Node `v26.15.0`，Vitest `4.1.11`，`node_modules` 软链自主仓依赖；无新增依赖。
- 范围：只用现有黑盒、V2 插件夹具、网络 fetch stub、Vitest 与既有单测；无真实商业密钥或外网商业调用。
- 说明：未修改`__tests__/blackbox/baseline.json`。临时探针仅在 worktree 内创建并已删除，未提交。

## 1. 历史行为摘要（7395f6e 实测 + 代码）

1. `src/search/service.ts` 统一计算：
   - `requested = params.numResults ?? search.max_results`
   - `limit = Math.min(requested, search.max_results_cap)`
   - 该 `limit` **同时**作为：调度器 `SchedulerRequest.limit`（传给各源）与渲染前最终截断 `limit`。
2. 服务层 `SearchParams`、MCP search schema、CLI 均无 `recall_limit` 字段；请求里附加的 `recall_limit` 被忽略/剥离。
3. 调度器把同一个 `req.limit` 传给：
   - V2 插件 `runtime.search(..., { limit: req.limit, ... })`
   - 原生源 `runtime.search(..., { limit: req.limit, ... })`（provider 再与配置 `limit`、官方上限取小）
   - DeepSeek `runtime.search(..., { limit: req.limit, ... })`（provider 再与配置 `limit`、客户端上限取小）
4. SearXNG 出站 `/search` 只有 `q`、`format`、可选 `pageno`/`language`/`safesearch`/`categories`/`engines`，**没有任何数量的参数**；网关仅在响应后按 `limit` 截断。
5. 反向图搜源（trace.moe / SauceNAO / 百度识图）调度接口不接收 `req.limit`，各自按配置 `max_results`（trace.moe 为 `tracemoe_max_results`，SauceNAO 为 `saucenao.max_results`，百度为 `baidu.max_results`）召回；其中 SauceNAO 把配置值写入出站 `numres`。最终渲染仍由 `limit` 截断。

## 2. 脱敏实测对照（变化 numResults）

### 2.1 真实网关 + 现有插件黑盒夹具（MCP HTTP）

`startBlackboxGateway()` 使用 `__tests__/blackbox/fixtures/bb-search/`；夹具固定返回 1 条结果，内容回显收到的 `options.limit`。临时探针连续调用：

| MCP 请求 | 插件收到 limit | 最终条数 | SearXNG 增量 |
|---|---:|---:|---:|
| `num_results=1` | 1 | 1 | 0 |
| `num_results=3` | 3 | 1 | 0 |
| `num_results=5` | 5 | 1 | 0 |
| `num_results=8`（大于此夹具配置 max_results=5） | 8 | 1 | 0 |
| 省略 num_results | 5（max_results） | 1 | 0 |
| 仅 `recall_limit=2` | 5 | 1 | 0 |
| `num_results=3, recall_limit=9` | 3 | 1 | 0 |

### 2.2 多结果 V2 插件（真实 loadExtensions + 正式搜索服务）

探针插件固定返回 12 条结果，并在正文回显收到参数；`max_results=10`、`max_results_cap=50`、`max_results`缺省 10：

| 请求 | 插件入参 limit | 源 rawCount | 最终条数 |
|---|---:|---:|---:|
| `numResults=1` | 1 | 12 | 1 |
| `numResults=3` | 3 | 12 | 3 |
| `numResults=5` | 5 | 12 | 5 |
| `numResults=10` | 10 | 12 | 10 |
| `numResults=20` | 20 | 12 | 12 |
| 省略 numResults | 10 | 12 | 10 |
| 仅 `recallLimit=4` | 10 | 12 | 10 |
| `numResults=2, recallLimit=9` | 2 | 12 | 2 |
| `max_results_cap=4, numResults=20` | 4 | 12 | 4（附“已按 4 条处理”） |

插件收到的 options 键固定为：`categories, category, hot, language, limit, safeSearch, signal, timeoutMs`，没有 `recallLimit` 或任何独立召回字段。

### 2.3 原生源（fetch stub，配置 limit 均为默认 10）

每个上游 stub 返回 25 条候选；`numResults` 同时改变出站字段与最终条数：

| 源 | 出站字段 | `numResults=3` 出站/最终 | `numResults=15` 出站/最终 |
|---|---|---:|---:|
| Exa | POST body `numResults` | 3 / 3 | 10 / 10（配置 limit 10） |
| Tavily | POST body `max_results` | 3 / 3 | 10 / 10（配置 limit 10） |
| Firecrawl | POST body `limit` | 3 / 3 | 10 / 10（配置 limit 10） |
| 知乎站内 | GET query `Count` | 3 / 3 | 10 / 10（配置 limit 10） |
| 知乎全网 | GET query `Count` | 3 / 3 | 15 / 15（配置 limit 20） |

注：客户端还有官方上限（Exa/Firecrawl 100、Tavily 20、知乎站内 10/全网 20），但当前第一层耦合是 `min(req.limit, 配置 limit)`。

### 2.4 DeepSeek 通用上游（fetch stub，配置 limit=10）

stub 返回 25 条候选；`numResults=3` 与 `numResults=15` 对照：

| 模式 | 出站路径 | 出站数量字段 | `numResults=3` 出站/最终 | `numResults=15` 出站/最终 |
|---|---|---|---:|---:|
| raw | `/v1/tools/search` | POST body `count` | 3 / 3 | 10 / 10 |
| harness | `/anthropic/v1/messages` | 无（body 键：`max_tokens,messages,model,thinking,tools`） | 无 / 3 | 无 / 10 |

两者客户端还会按 options.limit 截断返回；raw 出站 `count` 被 `min(options.limit, 50)` 夹取，harness 出站 payload 不携带数量字段。

### 2.5 SearXNG（fetch stub 网络夹具，返回 15 条）

`createSourceRerankFixture` + `via=searxng`，`max_results` 缺省 10、`max_results_cap=50`：

| 请求 | 出站 `/search` 查询参数 | 源 rawCount | 最终条数 |
|---|---|---:|---:|
| `numResults=3` | `q, format=json, categories=general` | 15 | 3 |
| `numResults=8` | 同上（无任何数量参数） | 15 | 8 |
| `numResults=12` | 同上（无任何数量参数） | 15 | 12 |
| 省略 numResults | 同上（无任何数量参数） | 15 | 10 |
| 仅 `recallLimit=4` | 同上（无任何数量参数） | 15 | 10 |

即 SearXNG 本身没有“网关要求几回来”的出站参数，变化 numResults 只影响网关最终截断；源实际返回量完全由实例/引擎决定。

### 2.6 反向图搜（fetch stub，配置默认 max_results=8）

`numResults` 只截断最终结果，不进入反图源调度/出站：

| 源 | 请求 | 出站参数（脱敏） | 源 rawCount | 最终条数 |
|---|---|---|---:|---:|
| trace.moe | `numResults=3` | `url, anilistInfo=1`（无数量参数） | 8 | 3 |
| trace.moe | `numResults=12` | 同上 | 8 | 8（受配置上限 8） |
| trace.moe | 仅 `recallLimit=3` | 同上 | 8 | 8 |
| SauceNAO | `numResults=3` | `output_type=2, db=999, numres=8, minsim=30, hide=0, url`（api_key 省略） | 8 | 3 |
| SauceNAO | `numResults=12` | 同上，`numres=8` 不随 numResults 变 | 8 | 8 |

SauceNAO 的 `numres` 只跟配置 `saucenao.max_results` 走；trace.moe 与百度识图出站没有数量参数，只有配置 `max_results` 决定源侧截断。

## 3. 历史行为与目标（最终返回 / 召回完全分离）

| 维度 | 历史行为（7395f6e） | 目标行为 |
|---|---|---|
| `num_results` | 同时驱动各源召回 limit 与最终渲染截断，并受 `max_results_cap` 夹取 | 只控制最终返回条数（及 `max_results_cap` 截断），**不得改变各源召回入参/出站数量** |
| 源召回 | 直接等于 `num_results ?? max_results`（再被 provider/配置上限夹取）；无独立请求参数 | 由独立召回目标控制（请求级 `recall_limit` / 源能力 / 配置默认值），与最终返回分离 |
| 插件入参 | `options.limit = min(num_results ?? max_results, cap)` | 不受 `num_results` 影响；缺省走源默认/独立配置 |
| 原生源/DeepSeek raw | 出站 `numResults`/`max_results`/`limit`/`Count`/`count` 随 `num_results` 变 | 出站数量只由独立召回目标决定，不随 `num_results` 变 |
| SearXNG/harness/反图 | 出站无数量参数或只读配置，但最终条数仍随 `num_results` 截断 | 最终条数仍随 `num_results`；源侧召回上限由独立配置/召回目标负责 |
| `recall_limit` | 不存在/被忽略；缓存与指标也没有独立召回维度 | 应可独立传入并进入缓存/指标/源调度语义，同时保持缺省行为兼容 |

本文件仅记录实施前真实基线，不代表已实现目标。

## 4. 采集与重放命令

基线代码在 `asg051-baseline` worktree 的 `7395f6e` 上执行：

```bash
# 现有黑盒（不设置 BLACKBOX_UPDATE_BASELINE，不重写 baseline.json）
npx vitest run __tests__/blackbox/gateway-blackbox.test.ts
npx vitest run __tests__/blackbox/search-sources-blackbox.test.ts

# 原生 / DeepSeek / 反图 / 重排截断 / 路由 / 服务既有测试
npx vitest run \
  __tests__/native-clients.test.ts \
  __tests__/deepseek-search.test.ts \
  __tests__/baidu-reverse.test.ts \
  __tests__/reverse-image.test.ts \
  __tests__/source-rerank-text.test.ts \
  __tests__/source-rerank-image.test.ts \
  __tests__/search-source-routing.test.ts \
  __tests__/service.test.ts \
  __tests__/search-params-validation.test.ts
```

本次实测结果：
- 黑盒 2 文件 / 11 用例通过（`gateway-blackbox` 7、`search-sources-blackbox` 4）。
- 既有相关测试 9 文件 / 198 用例通过。
- 临时探针（`__tests__/blackbox/` 内临时文件，跑完删除）复用 `startBlackboxGateway`/`mcpCall`、`loadExtensions` + `createRuntimeSearchService`、`createSourceRerankFixture`、`makeFetchStub`，固定上游返回 25（反图 12）条并打印上表字段；6 个探针用例通过。
- 复现要点：所有外部源用本机 loopback/`vi.stubGlobal("fetch")` 响应固定候选；变化 `numResults` 观察插件回显 `limit`、出站请求字段与 `metrics.finalCount`/渲染条数；禁止调用真实商业 API。
