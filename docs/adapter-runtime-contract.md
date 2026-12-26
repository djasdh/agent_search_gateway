# Adapter Runtime Contract V1

> 本文定义自网关 0.7.0 起从静态适配器仓库发现、安装、加载并在 Python 中立即使用的运行时契约；仓库布局与摘要规则见 [Adapter Repository Protocol V1](adapter-repository-contract.md)。

## 1. 进程模型

- **磁盘共享安装事实**：所有进程通过同一安装根 `data/extensions/<id>/` 观察已安装扩展与收据；磁盘是唯一跨进程共享事实。
- **Node 宿主进程持有加载状态**：HTTP 服务与 stdio 服务是长期 Node 宿主，持有已加载模块与注册表，并在其生命周期内处理多份 Python 脚本子进程；这些脚本共享同一宿主的加载状态与注册表。CLI `asg python` 每次启动独立 Node 宿主进程。**Python 子进程每次脚本新建**，只持有脚本局部状态，不跨脚本复用。
- **进程独立与无同步成本**：不引入全局 IPC、跨进程快照、generation 或后台同步。进程内按需加载并复用；普通 `search` / `fetch` / `resolve` / `publish` 不读取仓库、不扫描安装目录、不重建注册表、不获取提交锁。`discover` 只读本地目录、收据/宿主状态或仓库索引，绝不执行包代码或探测上游。
- **仅在持久化写入时协调**：安装、更新、卸载按 `adapterId` 获取跨进程提交锁。已加载版本的更新或卸载只在下一个 Node 宿主进程生效；动态新增安装可在当前宿主同步可见（见第 5 节）。
- **无隐式同步或热替换**：不提供后台同步或热替换；磁盘安装、仓库配置或私有绑定变化只按上述进程与锁规则生效，当前宿主不替换已加载版本。

## 2. Python 接口

脚本全局函数仍由 `asg.__all__` 注入。V1 扩展 `discover(repository=...)` 并新增 `install(target)`；普通 URL 抓取可以用 `fetch(target, source=...)` 指定优先实现（含插件、`native:tavily` / `native:firecrawl` 与 `builtin:web`）。逐源配额、分发与源状态由网关自动管理，不新增 Agent 函数或参数（见[使用指南](usage.md)）。Agent 组合 `discover`、`install`、`search`、`fetch`、`resolve` 与 `publish` 完成业务，网关不提供平台或站点专用函数。

### 2.1 `discover`

```python
def discover(query='', *, tool=None, match='fuzzy', limit=10, repository=False, page=None, group_by=None): ...
```

- `query` 最长 256 字符；`tool` 为 `"search"`、`"fetch"`、`"object"` 或 `None`；`match` 为 `"fuzzy"`/`"exact"`/`"regex"`，默认 `"fuzzy"`；`limit` 为每页条数 1–50，默认 10；`page` 为从 1 开始的正整数，省略时默认第 1 页并允许按需跨页迭代，显式指定时只读取并迭代该页；限制与匹配规则沿用现有能力目录与桥接层严格白名单。
- `tool=None` 表示不按工具过滤：Python 层向桥接转发时省略该键，不能传 `null`；桥接严格白名单会拒绝 `tool: null` 为 `PYTHON_BRIDGE_INVALID_PARAMS`。
- 先按原有规则筛选、匹配、排序、去重，再分页；返回 `{page, page_size, total, total_pages, results}` 结果对象（映射），支持 `result["results"]`、下标、`len`、`bool`、切片与 `json.dumps`。空目录第 1 页可读且 `total_pages=1`；越界抛出 `AsgError`（`code=CAPABILITY_PAGE_OUT_OF_RANGE`），消息包含请求页码、总页数与总条数。不新增搜索 ID 或额外快照。
- 不指定 `page` 时，直接迭代结果对象保留 `query`/`tool`/`match`/`limit`/`repository` 参数按需读取后续页，`break` 立即停止且不预读下一页，也不重查首页；显式 `page` 仅该页。
- `group_by="adapter"` 仅支持仓库查询（`repository=True` 或仓库名）：按 `(repository, adapterId)` 聚合，先筛选匹配适配器再按适配器分页，`total` 为匹配适配器数；每条记录保留 `repository` / `adapterId` / `displayName` / `description?` / `available` / `version` / `packageSha256` / `verification` / `requires` / `installed` / `loaded`，`capabilities` 含该适配器全部能力（查询仅命中一项时也保留其余能力），跨仓库同名不合并；聚合记录可直接传给 `install(record)`。默认不传时保持按能力返回；本地 discover 与 MCP 不支持。
- `repository=False`：只查**本地**能力目录，能力记录字段与现有实现**完全一致**（`tool`、`sourceId`、`displayName`、`description?`、`available`、`capability`），不增加仓库字段，不读取仓库。本地 `tool="object"` 仅列当前宿主已加载插件声明的对象类型（不扫描未加载/未启用插件）；`web@` / `file@` 引用不依赖对象目录，可直接用 `fetch` 读取。
- `repository=True`：查所有已启用仓库索引；`repository="<name>"`：查指定仓库。静态元数据字段（能力字段与 `repository`、`adapterId`、`version`、`packageSha256`、`verification`、`requires`）取自仓库索引（含有效缓存）；本地状态字段（`installed`、`loaded`、`available`）可读取本地安装收据与当前 Node 宿主状态，但不得下载或执行包、不得探测上游、不得调用 `tools/list`。
- **多仓独立失败**：每个被请求仓库独立处理。读取/刷新失败时若有上一份有效缓存则回退缓存并记录告警；无有效缓存则记录该仓库失败并跳过；其余仓库候选仍返回；仅当所有被请求仓库都失败时抛错（单仓抛自身错误，多仓按稳定顺序取首个失败码）。日志报告仓库名与错误类别，不泄露凭据。
- 显式指定未配置或已禁用仓库报 `REPOSITORY_NOT_FOUND`；`repositories.yaml` 声明 schema 不支持报 `REPOSITORY_INVALID`。

#### 仓库记录返回字段

仅 `repository=True/<name>` 的仓库记录在现有能力字段基础上增加下表；本地记录不带这些字段：

| 字段 | 类型 | 含义 |
| --- | --- | --- |
| `repository` | string | 来源仓库消费端名 |
| `adapterId` | string | 适配器 ID |
| `version` | string | 包版本 |
| `packageSha256` | string | `adapter.json` 原始字节摘要 |
| `verification` | string | 仓库业务实测状态 `passed`/`partial`/`failed`/`untested` |
| `requires` | object | `{"commands": string[], "credentials": string[]}` |
| `installed` | bool | 当前安装根是否存在与记录一致的包（`adapterId` + 来源 origin + `version` + `packageSha256`） |
| `loaded` | bool | 当前 Node 宿主是否已加载该安装包（版本与摘要一致） |
| `available` | bool | 只表示这一项能力是否可用。仓库记录还须与已安装、已加载的包身份一致；同一包的不同能力可以给出不同结果。 |

- 索引条目按 `capabilities` 展开为多条结果：`tool`、`sourceId`、`capability` 取自能力记录；`displayName` 使用索引 `name`；`capabilityKey` 是从 `capability` 现有字段（`search.category`、`fetch.name`、`object.type`）导出的**内部去重键，不是返回字段**。索引能力非空，`search` 的 `sourceId`/`category` 来自正式能力目录，`object.sourceId` 等于 `adapterId`。
- 多仓按 `(repository, adapterId, tool, sourceId, capabilityKey)` 去重；匹配与排序复用现有本地目录规则，并覆盖 `adapterId`、`name`、`description`、`aliases` 与能力字段。
- 对象业务别名 `capability.aliases` 仅用于发现对应对象。安装前从仓库索引检索，安装并加载后从本地 manifest 的 `objects[].aliases` 检索。可将命中的仓库记录传给 `install`；别名字符串不能代替 `adapterId` 或对象引用。旧包可省略此字段。

### 2.2 `install`

```python
install(target)
```

`target` 只接受两种形式：

1. **精确字符串** `"[repository:]adapterId"`：省略仓库名为 `official`；精确解析，禁止模糊匹配、别名安装或搜索源 ID 安装；仓库未配置/禁用报 `REPOSITORY_NOT_FOUND`。
2. **直接发现记录**：只读取并转发 `repository`、`adapterId`、`packageSha256`，其余字段忽略；网关按当前配置索引重新解析：不存在报 `ADAPTER_NOT_FOUND`，`packageSha256` 不一致报 `ADAPTER_SNAPSHOT_CHANGED`，字段缺失或类型错误按参数非法拒绝。

安装规则：

- 不存在模糊安装；字符串须符合仓库名与 V2 ID 规则（排除 `web`/`file`）。
- **先查现有有效安装**：命中可复用包时不下载；字符串目标命中同源同适配器的有效安装可直接离线复用，即使索引有更高版本也不隐式升级，返回实际安装版本/摘要与 `changed=False`；不得按 `adapterId` 盲复用，必须核对来源 origin、完整包身份与当前宿主已加载版本。
- **来源与加载冲突**：同一别名当前配置 origin 与收据 origin 不同（或同 `adapterId` 跨不同 origin）报 `ADAPTER_CONFLICT`；当前 Node 宿主已加载同 `adapterId` 的另一版本/摘要时报 `ADAPTER_CONFLICT`，不得返回成功。
- **摘要一致**：发现记录只绑定 `packageSha256`，不绑定仓库提交；带摘要目标须与重新解析索引及下载校验一致（`ADAPTER_SNAPSHOT_CHANGED` / `ADAPTER_INTEGRITY_FAILED`）。GitHub 每次安装内部固定单一提交，无关仓库提交变化或失败不影响复用/安装。
- 缺少 `requires.commands`/`credentials` 或必要配置不阻止落盘与加载，通过 `missing` 报告缺项，运行时不得自动安装外部条件。
- 安装成功即**同步 ACK**：同一脚本及同一 HTTP/stdio 宿主的后续脚本立即可见并使用新能力；同一脚本可连续调用多次安装多个。失败或加载失败抛 `AsgError`（`RuntimeError` 子类，读取 `exc.code`）。

返回字典：

| 字段 | 类型 | 含义 |
| --- | --- | --- |
| `id` | string | `adapterId` |
| `repository` | string | 来源仓库消费端名 |
| `version` | string | 磁盘实际版本 |
| `packageSha256` | string | 磁盘实际包摘要 |
| `installed` | bool | 磁盘安装成立（成功返回为 `true`） |
| `loaded` | bool | 当前 Node 宿主已加载（成功返回为 `true`） |
| `availability` | string | 包级运行时状态：`full` 全部能力可用，`partial` 仅部分能力可用，`none` 没有可用能力。与仓库业务验收 `verification` 相互独立。 |
| `changed` | bool | 本次是否首次写入磁盘安装；复用为 `false`，并发同包仅一个为 `true` |
| `missing?` | object | 有缺失条件时报告 `{"commands": string[], "credentials": string[], "configuration": string[]}`，三个数组可分别为空。提供方也可能因自身状态不可用。 |

#### 接口与错误访问

- `src/python/bridge.ts` 注册 `search`、`fetch`、`resolve`、`discover`、`publish` 与 `install`；`install` 只接受 `target`，`discover` 透传 `repository`、`page` 与严格白名单参数并返回分页结果对象，其余方法既有参数与返回投影保持兼容。
- `runtime/python/asg.py` 在 `search` 中把 `engines` / `categories` 的发现记录分别投影为 `sourceId` / `capability.category` 并传给桥接；仓库发现记录沿用同一形状。`discover` 分页结果当前页可直接传给 `search` 的 `engines`/`categories`（只投影当前页记录，不跨页扩大来源），单条发现记录也可直接传给 `install(record)`；`search` 的 `engines`/`categories` 必须传**发现记录**（来自 `discover(tool="search")`）或字符串；`install` 返回值不含 `tool`/`sourceId`/`capability`，**绝不能传给 `search`**。
- 普通 URL 的 `source` 接受抓取来源 ID（含 `native:tavily` / `native:firecrawl`、`builtin:web`）或 `discover(tool="fetch")` 记录，只投影 `sourceId`。平台插件接管后执行失败只向其他匹配插件回退；未匹配普通 URL 由网关依次尝试启用的原生商业抓取源并最终以内置 Web 兜底；显式 native 优先（未知/禁用/不可用返回 `FETCH_SOURCE_INVALID` 且不回退），显式 `builtin:web` / `web@` 直达内置 Web。回退成功附 `errorCounts`，全部失败才详细列出各尝试项；所有尝试共用取消与 `fetch.timeout_ms` 总期限（不因回退重置）。对象读取不接受 `source`。配置、配额/分发与状态持久化见[使用指南](usage.md)，选源细节详见[抓取插件契约](fetch-plugin-contract.md#普通-url-的选源与回退)。
- `AsgError` 在 Python 引导模块中定义，`asg.__all__` 不包含它，脚本全局**不一定**存在。捕获用 `except RuntimeError as exc` 读取 `getattr(exc, "code", None)`，或显式 `from asg import AsgError`。

### 2.3 示例

短小天气脚本（一条命令）：

```sh
asg --root "$HOME/.local/share/asg" python -c '
ack = install("official:open-meteo-cmer81")
print(ack["id"], ack["version"], ack["changed"], ack["availability"])
if ack["availability"] == "full":
    place = fetch("open-meteo-cmer81@geocoding=Berlin")
    print(resolve(place["links"]["forecast"])["data"]["daily"])
'
```

B 站搜索示例（**前提**：官方仓库启用、B 站适配器所需上游 transport 已配置，例如 `mcp<2` 及有效的 `mcp_server.py` 路径/绑定；不要求已预装）：

```python
rec = next(
    r for r in discover("bilibili-mcp", tool="search", match="exact", repository="official")
    if r["capability"]["category"] == "videos"
)
install(rec)
# rec 是 discover(tool="search") 的仓库发现记录，不是 install 返回值；同时传给 engines 与 categories。
hits = search("Python", engines=[rec], categories=[rec], limit=2)
```

## 3. 持久化、加载与私有配置

### 3.1 安装目录与收据

```text
data/extensions/<adapterId>/
├── adapter.json              # 已校验元数据副本，用于 requires 与审计
├── asg-extension.json        # 安装文件，V2 manifest
├── index.mjs                 # 安装文件，entry 固定
├── gateway.yaml              # 仅 services 含 mcp 时存在，定义私有 MCP 来源
└── .installation.json        # 安装收据（非包内文件）
```

安装和磁盘复用均核对 `adapter.json.files` 与 manifest 声明。非 MCP 包安装目录共四个文件，使用 MCP 的包共五个。收据格式相同，不写入 `README.md`、`verification.json`、`generation.json`。收据：

```json
{
  "schemaVersion": 1,
  "id": "example-notes",
  "repository": "official",
  "version": "1.2.0",
  "origin": {"type": "github", "repo": "djasdh/asg-adapters"},
  "revision": "0123456789abcdef0123456789abcdef01234567",
  "packageSha256": "<64 位小写十六进制>",
  "installedAt": "2026-12-21T00:00:00Z"
}
```

- `schemaVersion` 固定 `1`；`origin` 必为对象：GitHub `{type:"github",repo:"owner/name"}`，HTTPS `{type:"https",url:"..."}`，本地 `{type:"local",path:"..."}`；比较来源时按归一化后的 `origin` 对象判断（同一别名指向不同 origin 即来源冲突）。
- `revision` 为 GitHub 锁定提交 SHA 或其他来源的规范修订标识（无独立修订时用 `packageSha256`）；`installedAt` 为 UTC ISO 8601，仅写入收据，不进入包摘要。
- 旧 V2 与旧 GitHub Release 目录可能无收据，继续按既有兼容规则加载并使用主配置；V1 安装不得静默覆盖无收据目录。

### 3.2 `EnsurePersisted`

持久化写操作顺序必须为：

1. **目标与来源校验**：校验目标、本地 `<root>/repositories.yaml` 声明（`version: 1` schema）与别名；仓库未配置/禁用报 `REPOSITORY_NOT_FOUND`，声明 schema 不支持报 `REPOSITORY_INVALID`；读取别名当前 origin。该步只读本地配置，离线命中复用不要求读取远程 `repository.json`。
2. **先查现有有效安装（不下载）**：无论磁盘是否存在，先记录当前 Node 宿主是否已加载同 `adapterId`；存在安装时校验收据、磁盘文件摘要与配置有效性：
   - 收据 origin 与目标来源不同 -> `ADAPTER_CONFLICT`；
   - 字符串目标且为同源有效安装 -> 直接复用（可完全离线，不访问仓库、不下载），`EnsureLoaded` 后返回 `changed=False`；不隐式升级；若当前宿主已加载另一版本/摘要 -> `ADAPTER_CONFLICT`，不得返回成功；
   - 发现记录目标且现有包 `packageSha256` 相同可复用（仍按配置索引/有效缓存校验记录摘要），不同则冲突；当前宿主已加载另一版本/摘要 -> `ADAPTER_CONFLICT`；
   - 无安装、无有效收据旧目录或损坏安装不得按 ID 盲复用或静默覆盖。
3. **独立 staging 预检（仅未命中时）**：解析配置索引并校验目标：发现记录 `packageSha256` 与索引不符报 `ADAPTER_SNAPSHOT_CHANGED`；摘要/文件集合/无路径与符号链接/manifest 身份失败报 `ADAPTER_INTEGRITY_FAILED`；包不兼容报 `ADAPTER_INCOMPATIBLE`；私有配置失败报 `ADAPTER_CONFIG_INVALID`。下载与校验只在唯一 staging 进行，不触碰正式目录。
4. **按 ID 跨进程提交锁**：更新、卸载与安装共用同一把锁；等待锁可取消。
5. **锁内复查**：重新核对来源 origin、完整包身份、当前宿主已加载版本；已有同包则丢弃 staging 幂等复用（`changed=False`）；不同来源/不同包/当前宿主已加载另一版本报 `ADAPTER_CONFLICT`；不得只凭 `adapterId` 复用。
6. **原子提交**：staging 内写好收据，通过目录级原子替换/带回滚交换提交完整目录；读者只能看到完整旧版或完整新版，失败恢复有效旧版。
7. **清理**：成功/失败均清理 staging；清理失败不得破坏已提交安装。

同一目标并发安装幂等：同包只有一个调用 `changed=True`，其余锁内复查复用；不同包争用同 ID 只一个成功、其余冲突，不留混合文件。取消沿用现有取消语义并清理 staging，不包装为 `ADAPTER_*`。

### 3.3 `EnsureLoaded`

- 插件的 `provides` / `objects` 决定注册哪些能力；`services` 只声明实现所需的宿主服务。比如声明 `provides: ["fetch"]` 的插件可通过 `ctx.http.request`、`ctx.mcp.call` 或本机 CLI 实现同一个 [FetchProvider 接口](fetch-plugin-contract.md)。Python 调用普通 `fetch(target)` 时平台插件仍按既有 URL 匹配规则优先分发，安装不改变已注册插件的优先顺序；未匹配时由网关走原生商业抓取与内置 Web 兜底链。
- 按 `adapterId` 缓存已加载结果；同一包并发加载合并为一次（single-flight），失败不留半注册状态。显式再次 `install` 会用当前提供方的元数据刷新可用性，不重新导入模块。仓库发现读取最近一次加载或安装时的能力状态，本地发现按当前提供方状态判断。
- 加载前校验磁盘包与收据/版本，动态导入入口并校验 V2 导出。**注册前统一冲突检查**：适配器 ID、对象命名空间（禁止 `web`/`file`）、搜索源 ID、抓取 provider ID 等不得与已加载扩展或内建命名空间冲突，冲突报 `ADAPTER_CONFLICT`。私有来源键只在包内检查重复与引用合法性，**不参与跨包冲突**。
- 检查通过后一次性提交注册表/对象表/来源表，**无部分状态**；已有网关入口闭包/对象分发/来源解析动态读取共享注册表，提交后立即可见新增对象命名空间与能力。
- **注册失败保留已提交安装**：磁盘安装不回滚；当前宿主注册表保持加载前状态。导入/导出/初始化失败报 `ADAPTER_LOAD_FAILED`，注册冲突报 `ADAPTER_CONFLICT`。
- 已加载版本不热替换、不热卸载；更新/卸载在下一个 Node 宿主进程生效。
- `requires.commands`（PATH 可执行命令）、`credentials`（环境变量非空值）或必要 `configuration` 缺失时仍加载，`install` 返回 `missing` 对象。共有条件缺失时整包为 `none`；某项能力独有的条件缺失不影响其他能力。不自动安装外部条件、不探测上游。

### 3.4 MCP 插件的私有 `gateway.yaml` 与绑定覆盖

本节只适用于 manifest 的 `services` 含 `"mcp"` 的 V1 包，包括同时声明其他服务的包。其他 V1 包不读取私有 YAML，不装配 MCP 绑定，不注入 `ctx.mcp`。

使用 MCP 的包必须提供私有 `gateway.yaml`，校验后保存在扩展目录，不写入主 `gateway.yaml`。必须是**非空映射**，只允许：

```yaml
search:
  sources:
    <包内来源键>:
      type: mcp
      adapter_only: true
      tool: <工具名>
      transport: <stdio 或 http 传输对象>
      timeout_ms: 30000        # 可选
extensions:
  <adapterId>:
    mcp_sources:
      - <包内来源键>           # 必须来自本包 search.sources
```

- 顶层只允许 `search.sources` 与 `extensions.<adapterId>.mcp_sources`；其他键、空映射 `{}`、空 `search.sources`、空/重复 `mcp_sources`、普通搜索源字段（`categories`/`input`/`output` 等）均报 `ADAPTER_CONFIG_INVALID`。
- 每项来源必须 `type: mcp` 且 `adapter_only: true`，字段集合沿用 `mcpAdapterOnlySourceSchema`；`mcp_sources` 必须去重且为包内 `search.sources` 子集。
- 私有来源按**包内命名空间**解析，仅在本包内检查来源键唯一/引用冲突；不同包同键互不可见、不冲突；`ctx.mcp.call("<包内来源键>")` 只能访问本包 `mcp_sources` 允许来源，`adapter_only: true` 使其不进入全局搜索目录。
- 用户可在主配置以 `extensions.<id>.bindings.<source>.transport` 覆盖传输：

```yaml
extensions:
  open-meteo-cmer81:
    bindings:
      open_meteo_cmer81_weather_forecast:
        transport:
          type: stdio
          command: /opt/venv/bin/python3
          args: ["/opt/upstream/mcp_server.py"]
```

- `<source>` 必须是包内声明来源；`transport` 必须是完整合法的现有 `stdio`/`http` 传输对象，**完整替换**包内 `transport`，不逐项合并；`type`、`adapter_only`、`tool`、`timeout_ms` 仍由包内配置决定。未知来源/字段或非法传输报 `ADAPTER_CONFIG_INVALID`。
- 覆盖只在该 Node 宿主进程内合成有效配置，不修改磁盘主 `gateway.yaml` 与包内 `gateway.yaml`，也不隐式同步到其他进程；更改后由新装配的宿主进程读取。
- 兼容旧 V2：主配置 `gateway.yaml` 现有的 `extensions.<id>.config` / `routing` / `storage_account` / `mcp_sources`、`search.sources`，以及 `secrets.yaml` 的 `extensions.<id>.<name>`，连同旧 GitHub Release 安装继续按既有契约工作；无私有 `gateway.yaml` 的旧包从主配置读取来源绑定。

## 4. 错误码与取消

失败抛 `RuntimeError` 子类 `AsgError`，`exc.code` 为：

| `code` | 触发条件 |
| --- | --- |
| `REPOSITORY_NOT_FOUND` | 仓库未配置，或显式指定/安装默认仓库但该仓库已禁用 |
| `REPOSITORY_UNAVAILABLE` | 已启用仓库不可访问、无有效缓存或读取失败 |
| `REPOSITORY_INVALID` | `repositories.yaml` 声明 schema 不支持，或 `repository.json`/`catalog/index.json` 结构、路径非法 |
| `ADAPTER_NOT_FOUND` | 精确 `adapterId` 不在解析索引中，或发现记录对应条目已不存在 |
| `ADAPTER_CONFLICT` | 同 ID 跨来源/不同包冲突、同一别名指向不同 origin、无收据旧目录占位、当前宿主已加载另一版本、注册命名空间冲突 |
| `ADAPTER_SNAPSHOT_CHANGED` | 发现记录 `packageSha256` 与重新解析索引不一致 |
| `ADAPTER_INCOMPATIBLE` | 包 `schema_version`/`kind` 不支持或 `gateway_min` 高于当前网关版本 |
| `ADAPTER_INTEGRITY_FAILED` | `packageSha256`、文件摘要、文件集合、路径/符号链接、manifest/entry 身份或收据校验失败 |
| `ADAPTER_CONFIG_INVALID` | 包内 `gateway.yaml` 或用户 `bindings.<source>.transport` 不符合约束 |
| `ADAPTER_INSTALL_FAILED` | 文件系统、staging、锁或原子提交等持久化操作失败（取消除外） |
| `ADAPTER_LOAD_FAILED` | 动态导入、入口语法/导出、初始化或注册准备失败（非冲突） |

参数形状/类型错误沿用现有严格校验（Python `TypeError`/`ValueError` 或 `PYTHON_BRIDGE_INVALID_PARAMS`）。**取消语义保留**：调用方中止传播现有取消错误（如 `PYTHON_BRIDGE_ABORTED`），不改写为 `ADAPTER_*`；清理 staging，保留完整有效安装。

## 5. 入口与兼容

- CLI `asg python`、HTTP `/mcp` `python`、stdio `asg python --mcp` 共用同一 Python 函数表与桥接校验，`discover` 新参数和 `install` 行为、返回字段、错误码一致。
- HTTP/stdio 的长期 Node 宿主在多个 Python 脚本子进程间共享已加载扩展：一个脚本安装并加载的新扩展，同一宿主处理的后续脚本立即可用；每个 Python 子进程仍每次新建。CLI 每次命令启动新 Node 宿主，已加载状态不跨命令共享，但磁盘安装保留并在下次按需加载。已加载版本的更新/卸载对当前 Node 宿主不热生效，下一个 Node 宿主（HTTP/stdio 重启或新 CLI 进程）生效。
- 不新增独立 MCP 工具；`python` 工具描述与 `help(discover)` / `help(install)` 需反映新增内容。并发脚本通过 `EnsurePersisted` 文件锁与磁盘事实协调。
- 旧 V2 与 GitHub Release 安装、主配置及 `secrets.yaml` 兼容不变；纯配置来源不受影响，不要求迁移旧目录。

## 6. 验收清单（C01–C14）

以下项在 CLI `asg python`、HTTP MCP `python`、stdio `asg python --mcp` 三个入口执行（进程相关项按第 5 节区分宿主与脚本子进程）。

| 编号 | 验收内容 |
| --- | --- |
| C01 | 仓库发现：`repository=False` 返回字段与本地发现完全一致；`True/<name>` 返回扩展字段；支持 `query/tool/match/limit`；多仓按 `(repository, adapterId, tool, sourceId, capabilityKey)` 去重（`capabilityKey` 为内部键、非返回字段）；每仓独立失败、有效缓存回退、部分失败仍返回其他候选并记录日志、全部失败抛错；禁用/未配置仓库抛 `REPOSITORY_NOT_FOUND`，声明 schema 非法抛 `REPOSITORY_INVALID`；索引能力非空、search sourceId/category 来自正式能力目录、object sourceId=adapterId；静态字段读索引（含有效缓存），本地状态读收据/宿主状态，不执行包、不探测上游。 |
| C02 | 精确安装：`install("[repo:]adapterId")` 默认 `official`，拒绝模糊/别名/搜索源 ID；`install(record)` 只取 `repository`/`adapterId`/`packageSha256` 并按配置索引重解析；返回值含 `id/repository/version/packageSha256/installed/loaded/availability/changed` 与可选 `missing` 对象 `{commands,credentials,configuration}`。 |
| C03 | 幂等与冲突：先查现有有效安装，字符串命中同源安装可离线复用且不下载、`changed=False`、不隐式升级；不按 ID 盲复用；同别名指向不同 origin、跨来源或不同包冲突；当前宿主已加载另一版本时不得返回成功；记录仅绑定 `packageSha256`，摘要不符 `ADAPTER_SNAPSHOT_CHANGED`；无关仓库提交变化/失败不影响复用。 |
| C04 | 即时使用：安装 ACK 后同脚本立即 `discover`/`search`/`fetch`/`resolve` 新能力，同一 HTTP/stdio 宿主的后续脚本亦可见；同脚本可安装多个；`search` 的 `engines`/`categories` 使用 `discover(tool="search")` 记录并同时传入，或使用字符串，绝不传 `install` 返回值。 |
| C05 | 进程区分：Node 宿主持有加载状态；HTTP/stdio 多脚本共享宿主，Python 子进程每次新建；另一 Node 宿主进程 B 已加载版本不受进程 A 更新/卸载影响，新 Node 宿主进程 C 使用磁盘最新事实；CLI 新命令新宿主；无全局 IPC/快照/generation；业务调用不扫描目录。 |
| C06 | 并发与锁：现有有效安装检查命中不下载；并发安装同一目标只有一个 `changed=True`、其余幂等复用且无损坏；不同包争用同 ID 不混合；安装/更新/卸载共用按 ID 跨进程锁；staging 独立且失败/取消清理；原子提交失败保留有效旧版。 |
| C07 | 无同步成本：`search`/`fetch`/`resolve`/`publish` 不读仓库、不扫描安装目录、不重建注册表、不获取提交锁；`discover` 不执行包代码。 |
| C08 | 失败完整性：`packageSha256`/`files` 摘要、缺/多文件、路径/符号链接、manifest/entry 身份失败报 `ADAPTER_INTEGRITY_FAILED`；包不兼容报 `ADAPTER_INCOMPATIBLE`；配置/绑定非法报 `ADAPTER_CONFIG_INVALID`；失败保留旧有效安装与仓库缓存；入口/包结构失败生产端不发布。 |
| C09 | 非 MCP 包不声明、不安装私有 `gateway.yaml`；`services` 含 `mcp` 时必须提供非空私有配置，仅允许 `search.sources` 与 `extensions.<id>.mcp_sources`，来源 `type: mcp`、`adapter_only: true`；来源键只做包内冲突检查、跨包同名隔离；用户 `bindings.<source>.transport` 完整替换传输、不改主配置与包文件，未知来源/字段报错。 |
| C10 | 按需加载：`EnsureLoaded` 按需/同包合并加载；注册前统一冲突检查（不把私有来源当跨包冲突）、提交无部分状态；已有闭包立即可见新增对象命名空间；注册失败保留磁盘安装且注册表不变；包级 `availability` 为 `full` / `partial` / `none`，逐能力 `discover` 返回对应布尔值；缺少命令/凭据/配置时 `missing` 为三数组对象，不自动安装外部条件。 |
| C11 | 错误与取消：错误码符合第 4 节（禁用仓库 `REPOSITORY_NOT_FOUND`、仓库 schema `REPOSITORY_INVALID`、包不兼容 `ADAPTER_INCOMPATIBLE` 等）；通过 `AsgError.code` 或捕获 `RuntimeError` 获取；取消沿用现有取消错误且不改写成 `ADAPTER_*`；失败/取消后磁盘与内存状态符合契约。 |
| C12 | 旧版兼容：无 `.installation.json` 的旧 V2 与旧 GitHub Release 安装继续发现、加载并使用主配置 `gateway.yaml`（含 `extensions.<id>.config`/`routing`/`storage_account`/`mcp_sources`、`search.sources`）及 `secrets.yaml` `extensions.<id>.<name>`；V1 不静默覆盖旧目录；纯配置来源与既有函数参数返回不变。 |
| C13 | 三入口一致：CLI、HTTP MCP、stdio 的 `discover`/`install` 字段、错误码、严格参数校验与宿主/脚本关系符合第 5 节；桥接新增 `install` 并透传 `repository`，`engines`/`categories` 均正确投影并传递，拒绝将 `install` 返回值传入 `search` 的误用。 |
| C14 | 收据与审计：收据字段为 `schemaVersion/id/repository/version/origin/revision/packageSha256/installedAt`；`origin` 为 `{type:"github",repo}` / `{type:"https",url}` / `{type:"local",path}` 对象，来源比对按 origin；GitHub 每次安装内部锁定同提交，非 GitHub 按摘要校验；收据缺失按旧版兼容、损坏按完整性失败；可选文档不进入安装目录。 |
