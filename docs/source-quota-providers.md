# 来源额度策略与厂商计量依据

本文档记录 `src/sources/policy.ts` 与 `src/sources/policies/` 的默认额度来源、预扣与反馈口径。
所有默认值只采用厂商官方文档可核验的事实；没有公开固定数值时不臆造额度。

**本地预算只覆盖 ASG 观测到的调用**（预扣、上游返回的 billing/用量反馈与明确的额度耗尽/限流事实），不是厂商实际账单，也不包含 ASG 之外的其他客户端或工具使用同一密钥产生的用量；`source_state.persistent: true` 时同一安装根下的 ASG 进程共享本地状态。厂商账单、实际余额与套餐限制以官方平台为准。同厂商不同 API Key 按各自密钥分别计算本地账户与预算；同一 API Key 的搜索与抓取共享预算。内置 Web 抓取不参与逐源配额。

> 核对日期：2026-12-22。以下链接均为当时访问的官方文档（Tavily / Firecrawl / Exa 使用 `.md` 页面；知乎使用开放平台官方文档与额度查询 API；DeepSeek 使用官方 Search 指南）。

## 默认策略总表

| 来源 | 规范 ID | 单位 `unit` | 默认额度 `limit` / `period` | 单次预扣 `units` | 依据 |
| --- | --- | --- | --- | --- | --- |
| Tavily | `gateway.search:tavily` | `credits` | `1000` / `monthly` | 搜索 `1` credit（现有请求固定 `search_depth: "basic"`） | [Credits & Pricing](https://docs.tavily.com/documentation/api-credits.md)、[Search](https://docs.tavily.com/documentation/api-reference/endpoint/search.md) |
| Tavily 抓取 | `native:tavily` | `credits` | `1000` / `monthly`（与搜索共享） | Extract basic 单 URL `1/5 = 0.2` credit | [Extract](https://docs.tavily.com/documentation/api-reference/endpoint/extract.md)、[Credits & Pricing](https://docs.tavily.com/documentation/api-credits.md) |
| Firecrawl | `gateway.search:firecrawl` | `credits` | `1000` / `monthly` | `2 × ceil(有效召回量 / 10)` credit | [Billing](https://docs.firecrawl.dev/billing.md)、[Pricing](https://www.firecrawl.dev/pricing.md)、[Search](https://docs.firecrawl.dev/features/search.md) |
| Firecrawl 抓取 | `native:firecrawl` | `credits` | `1000` / `monthly`（与搜索共享） | Scrape v2 Markdown `1` credit/页 | [Billing](https://docs.firecrawl.dev/billing.md)、[Scrape](https://docs.firecrawl.dev/features/scrape.md) |
| Exa | `gateway.search:exa` | `usd` | `10` USD / `monthly`（Starter 每月 `$10` credits） | `$0.007` 基础（`auto` 含前 10 条）+ 超出 10 条每条 `$0.001` | [Pricing](https://exa.ai/docs/admin/pricing.md)、[Billing](https://exa.ai/docs/admin/billing.md)、[Search Quickstart](https://exa.ai/docs/search/quickstart.md)、[Search API](https://exa.ai/docs/reference/search.md) |
| 知乎（站内/全网） | `gateway.search:zhihu` / `gateway.search:zhihu_web` | `requests` | 未配本地 `limit` 时搜索前校验官方免费余额；显式额度共享 / `daily`（见说明） | `1` 次请求 | [开放平台文档（`quota`、`billing_price`）](https://developer.zhihu.com/console/api/v3/docs)、[额度查询 API](https://developer.zhihu.com/api/v1/quota) |
| DeepSeek 上游 | `gateway.upstream:deepseek` | `requests` | 官方 API `0` / `daily`；自建或代理 `base_url` `-1` / `daily`（见说明） | `1` 次请求 | [DeepSeek Search](https://api-docs.deepseek.com/guides/search) |
| 反图（SauceNAO / 百度 / trace.moe） | `gateway.reverse_image:saucenao` / `baidu` / `tracemoe` | `requests` | 未配置时不设本地次数上限（`-1`）/ `daily` | `1` 次请求 | 未配置不臆造服务端固定额度，仅采用显式逐源 quota |
| SearXNG / MCP / 第三方扩展 / 未知来源与抓取 | 未识别 ID（如 `searxng`） | `requests` | 未配置时不设本地次数上限（`-1`）/ `daily` | `1` 次请求 | 非商业、自建或协议/条款不明，保持既有可用性 |

内置 Web 抓取（`builtin:web`、`web@`、`ctx.fetch.page`）不参与逐源配额，也不计入上述本地预算。

补充说明：

- **Tavily**：官方免费额度为每月 1,000 API Credits（无信用卡）。现有 `/search` 使用 `basic`，每次 1 credit；Extract `basic` 每 5 次成功 URL 提取 1 credit，因此单 URL 抓取预扣 `0.2`。一次抓取多个 URL 或启用 advanced 时需在调用方/配置侧调整，不能套用本表单 URL 预扣。Tavily 的 `include_usage`/响应 `usage.credits` 可返回实际 credit；Extract 的 `usage` 在累计成功 URL 未满 5 次前可能为 0。
- **Firecrawl**：官方免费额度为每月 1,000 credits（每月刷新，不结转）。Search 每 10 条结果 2 credits，按 10 向上取整（1–10 条 = 2，11–20 条 = 4）；当前搜索未开启 `scrapeOptions`。预扣基于**有效召回量**（显式召回量不超过 `search.firecrawl.limit`，缺省 10、上限 100）。Scrape 每页 1 credit；JSON/问答/高亮/PDF 逐页解析/拦截检查等会加价，当前“Scrape v2 Markdown”基础抓取不含这些选项，故预扣 1 credit；PDF 多页等扩展计量未在本策略里伪造，如适配器上报实际 `creditsUsed` 则以反馈结算。
- **Exa**：Starter 免费计划每月重置 `$10` credits（不累计；文档另述首次团队完成 onboarding 的一次性 `$10` bonus，未计入默认月额度）。`/search` 的 `auto` 基础价 `$7/1k requests`，含前 10 条结果；超过 10 条每条 `+$1/1k`；`highlights`/`text` 不加价，只有 `summary` 额外 `$1/1k pages`。现有客户端请求为 `type: "auto"` + `contents: { highlights: true }`，没有 `summary`，因此默认预扣按有效召回量（不超过 `search.exa.limit`，缺省 10、上限 100）计算 `auto` 基础价 + 超 10 条部分。响应 `costDollars` 映射到 `GatewayBillingInfo.cost` 时按 USD 反馈。
- **知乎**：官方每日免费额度按账号/额度组动态配置，没有公开固定次数，需通过官方免费 `GET /api/v1/quota?APIIDs=zhihu_search`（站内）或 `GET /api/v1/quota?APIIDs=global_search`（全网）查询 `RemainingQuota`。在未显式设置 `quota.limit` 时（即使配置了 `period` 或 `retry_interval`），每次业务搜索前先执行该额度查询，只有对应 `APIID` 的 `RemainingQuota` 为正数才发送业务搜索请求；`RemainingQuota` 为 `0` 按额度耗尽处理，缺失/非数字/结构异常或额度接口自身失败视为未确认免费余额，不发送业务请求。显式配置 `search.zhihu.quota.limit`（`0`、`-1` 或正整数）时跳过免费额度查询，改由本地预算控制；该显式额度、周期与重试间隔对站内和全网两边共享。同一账号多个 Access Secret 的官方额度规则以厂商为准；ASG 本地预算按不同密钥分别计算。
- **DeepSeek**：官方 Search API 未提供固定免费额度，官方文档按成功非空请求计费（约 `$0.75 / 1000` 次）。因此当生效的 `base_url` 指向官方 `api.deepseek.com` 时（raw 与 harness 均按各自生效的 `base_url` 判断），未显式配置 `quota.limit` 的默认 `limit` 为 `0`，即不会发起调用；需启用源、配置密钥并显式配置正整数 `limit` 或 `-1`（明确不限）才可使用。自建或代理 `base_url`（非 `api.deepseek.com`）默认 `limit: -1`、`period: daily`，按普通自建来源处理，显式 `quota` 仍可覆盖。Harness 模式的服务端搜索不计入 Search API 请求费用，但**仍会产生模型 token 成本**，不在本地 requests 配额中计量。
- **反图来源**：SauceNAO、百度识图、trace.moe 的逐源 quota 可分别覆盖 `limit`/`period`/`retry_interval`，未配置时不设本地次数上限，不推测服务端固定免费次数。SauceNAO 账户以 `secrets.search.reverse_image.saucenao.api_key`（或 `SAUCENAO_API_KEY`）隔离；百度与 trace.moe 无 key，使用各自规范来源账户。
- **SearXNG、MCP、第三方扩展与未识别来源**：未配置 quota 时不设本地次数上限（`-1`）、`period: daily`，不阻塞既有可用源；用户可逐源配置 quota。SearXNG 具名子项共享父实例账户与配置。内置 Web 不属于此类别且不参与配额。

## 配置读取与覆盖优先级

只读取已知规范 ID 的 Map 声明（搜索别名在进入 policy 前已解析），`settings` 已由 schema 校验类型：

- 原生搜索/抓取：`search.<vendor>.quota`（`exa` / `tavily` / `firecrawl` / `zhihu` / `deepseek`）与 `fetch.<vendor>.quota`（`tavily` / `firecrawl`）。
- 配置搜索源：`search.sources.<key>.quota`（SearXNG、MCP 等；具名 SearXNG `<父实例id>:<引擎名>` 共享父来源配置）。
  - 名为 `tavily` 或 `exa` 的配置源实例与原生 `gateway.search:tavily` / `gateway.search:exa` 完全独立：只读自身 `search.sources.<key>.quota`，不读原生 `search.<vendor>.quota`，账户也不同。
- 原生反图：`search.reverse_image.saucenao.quota`、`search.reverse_image.baidu.quota`、`search.reverse_image.tracemoe_quota`（trace.moe 的 quota 为扁平字段）。
- 第三方搜索扩展：`extensions.<完整engineId>.quota`（按已有 `routing` 完整 engineId 键惯例）。
- quota 对象字段：`limit`（非负整数；`-1` 明确不限，`0` 为零额度/禁用）、`period`（`daily` | `monthly` | `once`）、`retry_interval`（正整数秒）。缺失默认耗尽后 **86400 秒（86,400,000 ms）** 再试。

合并规则：

1. 原生搜索/抓取共享同厂商预算：按 `search.<vendor>.quota` 优先于 `fetch.<vendor>.quota` 逐字段合并 `limit`/`period`；任一侧配置即对两侧生效（知乎显式额度同时作用于站内与全网）。
2. `retry_interval` **不跨侧继承**：搜索取 `search.<vendor>.quota.retry_interval`（否则默认 86400 秒），抓取取 `fetch.<vendor>.quota.retry_interval`（否则默认 86400 秒），允许两侧独立不同。
3. 反图、配置搜索源、第三方扩展在自身 quota 路径合并覆盖；`limit: 0`/`-1` 是显式值，不会被默认值回填。
4. DeepSeek 未显式配置 `quota.limit` 时按生效 `base_url` 选择默认：官方 API 为 `0`，自建/代理为 `-1`。

## 共享账户与隔离

- 原生商业服务 API 密钥统一复用 `src/sources/credentials.ts` 的 `nativeApiKey(secrets, vendor)`（按原生 provider 同一口径解析 `secrets.search.<vendor>.api_key`，支持 `env:NAME` 引用，空则回退标准环境变量 `EXA_API_KEY` / `TAVILY_API_KEY` / `FIRECRAWL_API_KEY` / `ZHIHU_ACCESS_SECRET` / `DEEPSEEK_API_KEY`），不在策略层重复实现。
- 反图 SauceNAO 密钥路径保持独立：读取 `secrets.search.reverse_image.saucenao.api_key`（支持 `env:NAME` 与 `SAUCENAO_API_KEY`）。
- 已知商业厂商账户标识为 `<vendor>:<SHA-256(vendor + NUL + apiKey) 十六进制>`，稳定且不暴露原始密钥；**同一厂商的不同 API Key 各自独立计算预算**。同一 API Key 的搜索与同一厂商抓取复用账户（Tavily/Firecrawl）；知乎 `zhihu` 与 `zhihu_web` 都复用 `secrets.search.zhihu.api_key`：未显式配置 `quota.limit` 的动态免费模式下按 `zhihu_search` / `global_search` 分别隔离本地账户，避免一侧额度耗尽阻断另一侧；显式配置 `quota.limit`（含 `-1`/`0`）时继续共享同一账户与本地预算。
- SauceNAO 账户为 `saucenao:<SHA-256(...)>`，密钥取 `secrets.search.reverse_image.saucenao.api_key`（支持 `SAUCENAO_API_KEY`），不同 Key 隔离且不暴露密钥。
- 其他未识别来源账户为 `source:<search|fetch>:<canonical id>`（SearXNG 具名引擎共享父实例账户；反图百度/trace.moe 与第三方扩展使用规范 ID），不读取或泄露密钥。

## 预扣与反馈提取

`sourceFeedback(policy, billing?, error?)` 返回 `{ used?, exhausted?, retryAfterMs? }`：

- **`used`**：按精确单位匹配提取已知实际用量，不做跨单位猜测：
  - `billing.usage` 中 `unit`（去掉首尾空白、忽略大小写）与 `policy.unit` 完全相同的条目求和；显式 `0` 保留为 `used: 0`。
  - 无匹配 `usage` 时：`unit === "requests"` 可用 `billing.upstreamCalls`；`unit` 与 `billing.cost.currency` 同币种（如 `usd`/`USD`）时可用 `billing.cost.amount`（包括 `estimated`，只采用上游上报值）。
  - 缺失或单位不匹配时省略 `used`，由状态层保留预扣量（不伪造 0）。
- **`exhausted`**：仅当 `error.quotaExhausted === true` 或 `error.category === "quota_exhausted"` 时为 `true`；不因 HTTP 429、`rate_limited` 或用量达到上限而推断。
- **`retryAfterMs`**：
  - 明确耗尽时优先保留上游给出的**有限正数** `error.retryAfterMs`，否则使用逐源 `policy.retryMs`（`retry_interval` 或默认 86400 秒）；不把耗尽等同于限流。
  - `error.category === "rate_limited"` 时仅在给出有限正数 `error.retryAfterMs` 时才返回暂跳；无明确正值、`0`、负数或非有限值均不暂跳。额度耗尽分支优先于限流分支。
- 非商业/未识别的不限来源同样支持明确的耗尽/限流反馈，使状态层可临时跳过；不会因为默认不设本地上限而忽略上游明确额度耗尽。

## 已知限制

- 本地预算只统计 ASG 观测到的调用与反馈，不是厂商实际账单；其他进程/工具或同厂商其他 API Key 的用量不计入当前账户；厂商价格、赠送额度、套餐与账单以官方平台为准。
- 没有可用实际计量时只做预扣，不伪造实际用量；真实 billing 缺项时状态层保留预扣量，可能比上游按块结算略保守。
- Firecrawl 额外 Scrape 选项（PDF 逐页、JSON、高亮、PII 等）与 Tavily 多 URL/advanced Extract 超出当前单 URL 基础路径，策略未猜测其成本；扩展选项需由调用侧或上游实际 billing 反馈修正。
- Exa 只用官方列出的 `auto` 基础价 + 超 10 条结果 + 不含 summary 的 `highlights` 成本；如未来改用 `summary`、`deep` 等其他类型，需要同步更新策略声明。
- 知乎未显式配置 `quota.limit` 时，每次业务搜索前会额外调用一次官方免费额度查询；该查询失败、余额为 0 或无法确认时不发送业务请求，并上报 `billing.usage: [{ unit: "requests", amount: 0 }]`；业务请求执行但未成功同样报告 `requests: 0`，成功报告 `requests: 1`。显式 `quota.limit` 可跳过该查询并完全使用本地预算。
- DeepSeek 官方 API 默认 `limit: 0`，未显式配置额度时不会调用；Harness 模式仍消耗模型 token，但不体现在本地 requests 配额中。
- 未增加任何第三方依赖；厂商文档链接仅作计量依据，运行时 policy 不访问网络（知乎额度校验属于业务搜索链路的前置官方检查，不访问其他厂商文档）。
