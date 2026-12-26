# Python MCP 与脚本入口

> **自 v0.6.1 起**，Linux x64、Linux ARM64 和 Windows x64 发行构建各自内嵌 CPython 3.12.16，直接运行 `asg python -c 'import sys; print(sys.version)'` 即可。源码检出不含解释器二进制，请像下方开发示例一样设置 `ASG_PYTHON`。使用 `--with` 时，指定的解释器需自带 pip。

## Agent 直接调用

网关的 HTTP `/mcp` 默认提供 `python`，与 `asg python --mcp` 的 stdio 工具共用调用契约。唯一必填参数是 `code`：

```json
{"code":"print(search('量子计算', limit=3))"}
```

`search` 默认按网关配置选源。若上下文已有来源 ID，直接传给 `engines`；已有对象引用，直接传给 `resolve`。仅在需要找新能力时使用 `discover()`，不要求每次调用先发现。每次执行都是新进程：跨调用可复用上下文里的 ID、引用和版本，同一次执行内可直接传原对象。逐源配额、轮换游标、明确耗尽/限流等待与原生商业抓取由网关自动管理（默认持久化于 `<root>/data/source-state.sqlite`，可切换宿主内存）；Agent 不需要配置这些能力，也没有新增参数，详见[使用指南](usage.md)。

从静态适配器仓库发现和安装也使用同一组函数：`discover(repository=...)` 查询已启用的仓库（按 `page`/`limit` 分页，省略 `page` 时可懒迭代全部页），`install(target)` 安装并立即在当前宿主加载。Python 只扩展这两个入口，不提供平台专用函数；搜索、抓取和对象读取等业务由脚本（agent）按需组合。仓库配置位于独立的 `<root>/repositories.yaml`，详见[适配器仓库协议](adapter-repository-contract.md)与[适配器运行时契约](adapter-runtime-contract.md)。

CLI 和 MCP 的脚本入口都会把 `asg.__all__` 中的函数以及 `AsgError` 异常类型放进脚本全局作用域。`help(search)` 可按需查看参数和返回值。自己导入的模块仍使用正常的 Python 导入方式，例如 `from asg import search, AsgError`。

## 定位与边界

- `asg python` 在本地以当前用户权限运行可信 Python 脚本，并让脚本直接调用网关的六个原子函数：`discover`、`install`、`search`、`fetch`、`resolve`、`publish`。
- **不是沙箱**：不要用它运行不可信代码；除 `publish` 的本地产物路径检查外，不要依赖它提供系统级隔离。
- **本地不依赖 HTTP 监听**：执行脚本和调用原子函数不需要先启动网关的 HTTP/MCP 服务，也不需要通过 HTTP 回环访问网关；配置中的搜索源或插件仍可能按自身配置访问外部网络。
- **HTTP 执行**：脚本在网关机器运行，使用网关已有的搜索、抓取、扩展和文件存储服务。能够调用 `/mcp` 的客户端也能以网关用户权限执行 Python。配置了 `gateway.token` 时沿用原有 Bearer 认证。
- 入口形式沿用 Python 官方命令行文档的三种脚本来源：`-c`、脚本文件、`-`（标准输入）。实际由 `asg` 本地引导脚本执行源码，当前范围以下文列出的参数和返回为准。

设置 `ASG_PYTHON` 时使用该值作为解释器命令（例如 `ASG_PYTHON=python3` 或解释器绝对路径）；未设置或值为空白时查找随包解释器，找不到会以 `PYTHON_MISSING` 报错。随包解释器随网关发行包更新，独立于 SearXNG 的虚拟环境；不要直接向该目录安装持久依赖。不带 `--with` 时不会自动安装或解析第三方包；预装库和 `--with` 的依赖隔离见下文。

## 入口形式

| 形式 | 含义 |
| --- | --- |
| `asg python -c '<code>'` | 执行命令行中的 Python 代码字符串 |
| `asg python path/to/script.py` | 读取脚本文件并执行；相对路径从调用目录解析 |
| `asg python -` | 从标准输入读取脚本源码并执行；不是给脚本程序传交互输入 |

## 配置根与工作目录

- **本地 CLI 与 stdio 的配置根（config root）**：由全局选项 `--root <dir>` 指定（未指定时沿用 `asg` 现有的根解析）。冷启动的仓库发现（`discover(..., repository=...)`）只读取该根下的 `repositories.yaml`、本地安装收据与当前宿主加载状态，不读取 `gateway.yaml`、`secrets.yaml`、扩展配置或扩展入口；首次其它原子调用（本地 `discover`/`search`/`fetch`/`resolve`/`publish`/`install`）时才按需读取配置并装配本地宿主。
- **工作目录（cwd）**：Python 子进程的工作目录是调用 `asg` 时所在的目录，不是 `--root`。脚本相对路径、脚本内的相对文件读写以及 `publish` 的路径边界都以这个 cwd 为准。
- 两者相互独立：可以从任意工作目录通过 `--root` 指向另一套配置根。只做纯计算时，配置根可以是空目录，不需要存在 `gateway.yaml`，也不会启动网关。

### 宿主装配与多进程

- 每次 `asg python` CLI 调用启动一个独立的 Node 宿主进程；每个 Python 脚本又在新的 Python 子进程中执行，脚本变量与模块状态不跨调用共享。
- HTTP `/mcp` 与 `asg python --mcp` 是长期运行的 Node 宿主；同一宿主处理的多个 Python 脚本共享该宿主的已加载扩展与注册表，但每个脚本仍是独立 Python 子进程。
- `install` 成功返回即表示同一脚本以及同一 Node 宿主后续脚本可立即使用新能力；它不会替换当前宿主已经加载的旧版本。已加载版本的更新或卸载只在下一个 Node 宿主进程生效（重启 HTTP/stdio 服务或新开 CLI 进程）。
- `data/extensions/<id>/` 是各进程共享的磁盘安装事实；普通 `search` / `fetch` / `resolve` / `publish` 不读取仓库、不扫描安装目录。没有后台同步或热替换；需要其他宿主生效时由其新进程按需加载磁盘上的最新包。

脚本默认执行期限为 5 分钟（MCP 可通过 `timeout_ms` 按需调整，上限 2147483647 毫秒），标准输出和错误输出各保留前 1 MiB。超限时结构化结果会带 `truncated: true`、`total_chars`、`returned_chars` 及各路 `stdout_*` / `stderr_*` 统计，返回内容按完整 UTF-8 字符截断；MCP 文本预览上限为 4096 字符，超限时附截断提示。大量数据请写文件并用 `publish` 交付。需要在脚本退出后继续运行的后台程序，应将其标准流显式重定向到文件或 `subprocess.DEVNULL`；继承脚本的管道会导致 CLI 等待管道关闭。

## 离线数据处理

发行包在构建时按 `runtime/data-requirements.txt` 向随包解释器安装以下预装数据依赖：

| 包 | 版本 |
| --- | --- |
| [Polars](https://docs.pola.rs/api/python/stable/reference/index.html)（`polars[rtcompat]`，含 `polars-runtime-32`、`polars-runtime-compat`） | 2.2.0 |
| [RapidFuzz](https://rapidfuzz.github.io/RapidFuzz/) | 4.0.1 |
| [XlsxWriter](https://xlsxwriter.readthedocs.io/) | 3.3.6 |
| `json-repair` | 0.64.10 |
| `mistune` | 3.4.0 |
| `python-dateutil` | 4.0.0 |
| `tzdata` | 2026.6 |
| `Babel` | 2.19.0 |

CLI、HTTP MCP 和 stdio MCP 都可以直接导入，不需要 `--with` 或 `packages`。源码开发或改用 `ASG_PYTHON` 时请在自己的解释器环境中准备这些库。完整平台 wheel 摘要见 `runtime/data-requirements.txt`。

以下示例在调用目录生成 `sales.xlsx`，用 `asg python sales.py` 执行：

```python
import polars as pl

rows = parse_text('''
销售明细
| 商品 | 金额 |
| --- | --- |
| Keyboard | 1,200.50 元 |
| Keyboard | 80.00 元 |
| Mouse | 99.00 元 |
''', 'table')
selected = fuzzy_search('keybord', rows, key='商品')
for row in selected:
    row['分'] = int(parse_text(row['金额'], 'number') * 100)
summary = pl.DataFrame(selected).group_by('商品').agg(pl.col('分').sum())
summary.write_excel('sales.xlsx')
print(summary)
```

这三个函数只在 Python 进程内运行，无需网关配置。`fuzzy_search(query, items, key=None, threshold=70, limit=10)` 按相似度降序返回原对象，`key` 可指定字段名或取值函数；默认对字符串取自身，对 Mapping 记录匹配 `title`、`text`、`ref` 中存在的字符串字段，缺失或 `None` 的字段忽略（列表输入只匹配这些字段，映射输入另匹配外层关系名），显式指定 `key` 时只匹配该字段或取值函数的结果。规范化后完全相等得 100 分，包含完整查询词至少得 90 分，阈值超过 90 时仍要求整体相似度达标。`fuzzy_match` 不接收 `limit`，只返回唯一最高分对象；无匹配返回 `None`，最高分并列抛出 `ValueError`。例如对上表用 `fuzzy_match` 查找键盘会遇到两条同名记录，应使用 `fuzzy_search` 保留两行。

`parse_text(text, kind)` 需要明确指定目标类型，解析失败抛出 `ValueError`。脚本也可以直接导入以下预装库使用完整 API：

| `kind` | 预装模块 | 解析结果 |
|---|---|---|
| `json` | `json_repair`、`mistune` | JSON 对象或数组，优先解析标记为 JSON 的 Markdown 围栏，允许部分格式错误 |
| `date` | `dateutil` | 年月日、ISO 日期、英文月份及年月日顺序的斜线或点号分隔格式，返回 `datetime.date` |
| `number` | `babel.numbers` | 可带千分位的数字，返回 `Decimal` |
| `table` | `mistune` | Markdown 表格，返回字典列表 |

## 依赖声明：`--with`

在脚本入口前声明一个或多个依赖：

```sh
asg python [--with NAME[==VERSION]]... (-c CODE | SCRIPT | -)
```

- 每个 `--with` 接受 `name` 或 `name==version`，可重复多次；所有 `--with` 都必须位于 `-c`、脚本路径或 `-` 之前。
- 仅面向本地可信脚本：依赖代码同样以当前用户权限执行，不构成沙箱或隔离。
- pip 以 `--target` 安装到 `--root` 下的 `data/python`，仅接受 wheel，不构建源码包。按平台、解释器 ABI、来源和依赖组合缓存安装结果，禁用 pip 自身的下载缓存，不写入随包解释器目录或用户全局环境。
- 默认从 PyPI 解析，不读取用户 pip 配置。设置 `ASG_PYTHON_WHEELHOUSE` 时，值必须是本地目录的绝对路径，此时仅从该目录离线解析 wheel，不访问网络索引（不接受相对路径或 URL）。
- 未固定版本的 `name` 首次解析后复用该结果；建议写作 `name==version`。该参数不是完整的传递依赖锁，不锁定全部传递依赖。
- 不传 `--with` 时维持原行为：不解析或安装第三方包。

## 可运行示例：无网关纯计算

```sh
DEMO="$HOME/.cache/asg-python-demo"
mkdir -p "$DEMO/root" "$DEMO/work"
cd "$DEMO/work"
printf '本地文件\n' > marker.txt

ASG_PYTHON=python3 asg --root "$DEMO/root" python -c "
import pathlib
print('calc=' + str(6 * 7))
print('cwd=' + str(pathlib.Path.cwd().resolve()))
print('file=' + pathlib.Path('marker.txt').read_text(encoding='utf-8').strip())
"
```

这里 `--root` 指向空的 `$DEMO/root`，脚本仍可正常运行；`cwd` 与读取到的 `marker.txt` 都位于调用目录 `$DEMO/work`。

另外两种入口同样可以在无配置根的目录中运行：

```sh
cat > demo.py <<'PY'
print("脚本文件")
PY

ASG_PYTHON=python3 asg --root "$DEMO/root" python demo.py

printf 'print("标准输入脚本")\n' | ASG_PYTHON=python3 asg --root "$DEMO/root" python -
```

## 六个网关原子函数

每个函数同步执行一次主机调用；参数按 JSON 序列化后交给宿主的固定白名单桥接层。除下表和各自小节列出的字段外，**其他关键字参数会被严格校验拒绝**，不会透传给后端。返回值转换为 Python 原生 JSON 类型（`dict` / `list` / `str` / `bool` / `int` / `float` / `None`）；主机拒绝或调用失败时抛出 `RuntimeError`，带稳定错误码时抛出其子类 `AsgError`，可直接读取 `exc.code`（例如 `PYTHON_BRIDGE_INVALID_PARAMS`），仅捕获 `RuntimeError` 仍兼容。

### `discover(query="", *, tool=None, match="fuzzy", limit=10, repository=False, page=None, group_by=None)`

发现搜索、抓取和对象能力。`repository=False`（默认）只读本地能力目录，不调用上游、不读取仓库；`repository=True` 查询所有已启用仓库，`repository="<name>"` 查询指定仓库，只读取仓库索引/有效缓存与本地收据、宿主状态，不下载或执行包代码、不探测上游。

| 参数 | 类型 | 必填 | 约束 |
| --- | --- | --- | --- |
| `query` | `str` | 否 | 最长 256 字符；省略或空字符串可用于枚举 |
| `tool` | `str` | 否 | `"search"`、`"fetch"` 或 `"object"`；`None` 表示不过滤（桥接转发时省略，不传 `null`）。对象行的 `capability.type` 是对象类型，`searchable` 表示是否声明范围搜索 |
| `match` | `str` | 否 | `"regex"`、`"exact"` 或 `"fuzzy"`（默认） |
| `limit` | `int` | 否 | 每页条数 1–50，默认 10；自动迭代时按该页宽逐页读取 |
| `repository` | `bool` 或 `str` | 否 | `False` 只查本地；`True` 查所有已启用仓库；非空字符串为仓库名 |
| `page` | `int` | 否 | 从 1 开始的正整数；省略时返回第 1 页并允许按需跨页迭代；显式指定时只读取并只迭代该页 |
| `group_by` | `str` | 否 | 仅仓库查询支持 `"adapter"`；按 `(repository, adapterId)` 聚合适配器并按其分页；本地 discover 与 MCP 不支持 |

先按原规则筛选、匹配、排序和去重，再做分页。返回当前页结果对象（`dict` 形状），不再是裸列表：

```python
{
    "page": 1,
    "page_size": 10,      # 每页条数，等于生效的 limit
    "total": 54,          # 筛选匹配去重后的总数
    "total_pages": 6,     # 总页数；空目录第 1 页也可读且 total_pages 为 1
    "results": [...],     # 当前页能力记录列表
}
```

结果对象像 `search` 的结果一样支持当前页操作：`result["results"]`、`result[0]`、`len(result)`、`bool(result)`、切片与 `json.dumps(result)` 均针对当前页；每项能力记录字段保持不变，包含 `tool`、`sourceId`、`displayName`、`available`、`capability`，以及可选的 `description`：

- `tool == "search"` 时，`capability` 包含 `category`、`requiresQuery`，可选 `description`、`aliases`、`examples`。
- `tool == "fetch"` 时，`capability` 包含 `name`，可选 `description`、`aliases`、`examples`。
- `tool == "object"` 时，`capability` 包含 `type`、`searchable`，可选 `description`、`aliases`、`refSyntax`、`examples`。本地与仓库都可按业务别名查找对象。`sourceId` 是对象命名空间，不是搜索引擎 ID。本地目录仅列当前宿主已加载插件声明的对象类型（不扫描未加载/未启用插件）；`web@` / `file@` 引用不依赖对象目录，可直接用 `fetch` 读取。传给 `scope` 的应为实际对象引用，不能直接传别名或发现记录。

不指定 `page` 时，直接迭代结果对象会保留 `query`、`tool`、`match`、`limit` 与 `repository` 参数按需逐页读取后续页；`break` 会立即停止且不预读下一页，也不会重新请求第 1 页。显式 `page` 的结果只返回该页且只迭代该页，不再请求后续页。不创建搜索 ID 或额外快照；每页重新读取当前目录或仓库有效缓存并应用同一筛选/排序/去重规则。空目录第 1 页返回空列表；页码越界抛出 `AsgError`，`code` 为 `CAPABILITY_PAGE_OUT_OF_RANGE`，消息明确给出请求页码、总页数与总条数。

发现记录仍可直接传给 `search(engines=...)/(categories=...)` 和 `install(record)`。把整个分页结果对象传给 `search` 的 `engines`/`categories` 时只使用当前页记录，不会自动跨页扩大来源；不要把整个结果对象传给 `install` 或 `fetch(source=...)`（会以 `TypeError` 拒绝）。

`repository=True` 或字符串时，每条结果在能力字段之外还包含 `repository`（仓库名）、`adapterId`、`version`、`packageSha256`、`verification`（仓库业务实测状态 `passed`/`partial`/`failed`/`untested`）、`requires`、`installed`、`loaded`、`available`。静态字段取自仓库索引，`installed` / `loaded` / `available` 取自本地收据与当前宿主状态；多仓结果按仓库与能力去重。未配置或禁用仓库报 `REPOSITORY_NOT_FOUND`，`repositories.yaml` 声明非法报 `REPOSITORY_INVALID`；每个仓库独立读取，单仓失败时回退有效缓存并记录日志，全部失败才抛错，部分失败仍返回其他仓库候选。

仓库查询可额外传 `group_by="adapter"` 按 `(repository, adapterId)` 聚合：先按同一匹配规则筛选适配器，再按适配器分页（`total` 为匹配适配器数）；每条聚合记录含 `repository`、`adapterId`、`displayName`、`description?`、`available`、`version`、`packageSha256`、`verification`、`requires`、`installed`、`loaded` 及 `capabilities`（该适配器全部能力，含 `tool`、`sourceId`、`displayName`、`description?`、`available`、`capability`）。即使查询只命中其中一项能力也保留其余能力；跨仓库同名适配器不合并。聚合记录可直接传给 `install(record)`；省略 `group_by` 时保持按能力返回。本地 discover 或 MCP 不支持该模式。

```python
# 自动按 limit=50 逐页遍历全部记录（break 不预读下一页）
for record in discover(repository=True, limit=50):
    print(record["repository"], record["adapterId"], record["sourceId"])

# 显式读取第 2 页（仅在确实存在第 2 页时），只迭代该页
first = discover("shared", tool="search", limit=20)
if first["total_pages"] > 1:
    page = discover("shared", tool="search", limit=20, page=2)
    print(page["page"], page["total_pages"], len(page), page["results"])

# 按适配器聚合：一个适配器一条记录，保留其全部能力并可直接安装
for adapter in discover(repository="official", group_by="adapter", query="gpw", limit=20):
    print(adapter["repository"], adapter["adapterId"], len(adapter["capabilities"]))
    install(adapter)
```

### `install(target)`

从静态适配器仓库安装并加载扩展。`target` 只接受两种形式：

1. **精确字符串** `"[repository:]adapterId"`：省略仓库名时为 `official`；按精确 ID 解析，不做模糊匹配、别名解析或把搜索源 ID 当作安装目标。仓库未配置或已禁用报 `REPOSITORY_NOT_FOUND`。
2. **发现记录**（来自 `discover(..., repository=...)` 的映射）：只读取并转发 `repository`、`adapterId`、`packageSha256`，其余字段忽略；索引重新解析后若摘要不一致报 `ADAPTER_SNAPSHOT_CHANGED`。

安装前先查找同源且有效的现有安装：命中时直接离线复用，不下载、不隐式升级，返回实际安装版本且 `changed=False`。不同来源或当前宿主已加载另一版本/摘要会报 `ADAPTER_CONFLICT`；摘要、文件集合、路径/符号链接或 manifest/入口身份校验失败报 `ADAPTER_INTEGRITY_FAILED`；包不兼容报 `ADAPTER_INCOMPATIBLE`；仓库数据不可用报 `REPOSITORY_UNAVAILABLE`。刷新失败时，使用旧缓存会发出告警。缺少外部命令、凭据或配置时仍落盘并加载，`missing` 对象用 `commands` / `credentials` / `configuration` 三个字符串数组报告缺项；不会自动安装外部条件。

成功返回安装确认（ACK）字典，包含 `id`、`repository`、`version`、`packageSha256`、`installed`、`loaded`、`availability`、`changed`，可选 `missing`。当前脚本与同一 Node 宿主后续脚本立即可见已加载的能力。ACK **不包含** `tool` / `sourceId` / `capability`，不能传给 `search`。失败抛出 `RuntimeError`/`AsgError`，可通过 `exc.code` 读取稳定错误码。

`ack["availability"]` 是包级字符串：`"full"` 表示全部可用，`"partial"` 表示部分可用，`"none"` 表示均不可用。请显式比较字符串，三个值在 Python 条件中都为真。部分可用时，安装后重新调用 `discover()` 查具体能力，每条结果的 `available` 是布尔值。仓库的 `verification` 只描述业务验收历史。

最小离线/本地仓库完整链路（前提：`<root>/repositories.yaml` 中已启用名为 `local` 的本地仓库，仓库根含 `repository.json`、`catalog/index.json` 和 `adapters/<adapterId>/`；目标适配器所需外部命令、凭据或绑定按 `requires`/私有配置准备，例如示例需要 `npx` 与外网）：

```python
ack = install("local:open-meteo-cmer81")
print(ack["id"], ack["version"], ack["changed"], ack["availability"])
if ack["availability"] == "full":
    place = fetch("open-meteo-cmer81@geocoding=Berlin")
    print(resolve(place["links"]["forecast"])["data"]["daily"])
```

也可以先发现再按记录安装，并把同一搜索记录用于搜索（前提：仓库已启用、适配器所需上游 transport/凭据已配置；示例须准备好 `bilibili-mcp` 的 `mcp_server.py` 绑定）：

```python
rec = next(
    r for r in discover("bilibili-mcp", tool="search", match="exact", repository="local")
    if r["capability"]["category"] == "videos"
)
ack = install(rec)
print(ack["id"], ack["version"], ack["availability"])
if any(item["available"] and item["capability"]["category"] == "videos"
       for item in discover(rec["sourceId"], tool="search", match="exact", limit=50)):
    hits = search("Python", engines=[rec], categories=[rec], limit=2)
```

### `search(query, **kwargs)`

执行一次搜索并返回分页结果对象：可读取当前页候选与分页元数据，也可直接迭代按需跨页读取。部分源失败时仍可能返回其余来源的候选；整次搜索失败时抛出 `RuntimeError`。

| 参数 | 类型 | 必填 | 约束 |
| --- | --- | --- | --- |
| `query` | `str` | 是（位置参数） | 普通搜索为非空白查询词；显式 `page` 翻页时为之前返回的 `search_id`（7 天内有效） |
| `scope` | `str` 或 `Mapping` | 否 | 限定在一个支持范围搜索的对象内；只发送 `ref` 和可选 `version`。不支持或版本不符时失败，不改为全局搜索 |
| `engines` | `list[str \| Mapping]` | 否 | 来源 ID 或搜索能力记录，记录中取 `sourceId` |
| `categories` | `list[str \| Mapping]` | 否 | 类别名或搜索能力记录，记录中取 `capability.category` |
| `match` | `str` | 否 | `"fuzzy"` 在正式目录近似选源、匹配类别，并为普通文本生成规范化变体；省略时按原规则精确选择 |
| `variants` | `list[str]` | 否 | 最多三个非空查询，例如 `search('pyhton', variants=['python'])`；拼写纠错或同义词可由调用方提供 |
| `limit` | `int` | 否 | 大于等于 1；每页交付数量，直接迭代时按该数量逐页获取。`num_results` 不是别名，误用会报错并提示改用 `limit` |
| `language` | `str` | 否 | 语言代码，如 `en`、`zh-CN`；省略时使用源默认值 |
| `safesearch` | `str` | 否 | 安全搜索：`"0"` 无、`"1"` 中、`"2"` 严 |
| `min_score` | `float` | 否 | 0–1；按最终展示分数过滤，缺失分数的候选保留 |
| `recall_limit` | `int` | 否 | 1–1000；单个搜索源的召回目标，省略时使用源默认行为；是否可调及实际数量取决于源能力 |
| `fanout` | `int` | 否 | 1–4；轮换批次宽度，每批同时查询的 rotating 源数量，默认 1 |
| `timeout_ms` | `int` | 否 | 正整数，上限 2147483647（Node.js 定时器上限）；本次搜索的总时间预算（毫秒），默认使用网关配置。超时后返回已完成的结果。显式 `page` 时不能传入 |
| `page` | `int` | 否 | 大于等于 1；显式翻页时只接受 `query=search_id` 与 `page`（可另带本地 `fields`），不能同时传入 `timeout_ms` 等其它搜索参数；只读取并迭代该指定页 |
| `fields` | `list[str]` | 否 | 本地展示投影，非空字符串列表，按请求顺序只返回指定字段；不传给桥接，可与显式 `page` 组合，跨页按需迭代保持同一投影。允许字段：`ref`、`title`、`url`、`text`、`sources`、`engines`、`score`、`published_at`、`range`、`version`、`key`、`image_url`、`thumbnail_url`、`resolution`、`image_format`、`image_source`；空列表、未知字段或非法类型在本机拒绝。缺失字段（含被省略的 0–0 `range` 与图像专属字段）为 `None` |

`engines`、`categories` 若提供则必须非空，可混用字符串和 `discover(tool="search")` 返回的记录（包括仓库发现记录）。只传 `engines` 不会推断 `categories`。元素提取后必须是非空白且不含逗号的字符串；必须传列表，直接传字符串（如 `engines='exa'`）会报错并给出数组示例（如 `engines=["exa"]`）。模糊选源有歧义时调用失败。原查询先执行，显式变体优先于自动变体（全半角规范化、空白合并、连字符或下划线分词），去重后最多追加三个查询，可能产生额外上游费用。`limit` 限制每页交付数量；显式 `page` 时不能再带 `limit`、`engines`、`categories`、`language`、`safesearch`、`min_score`、`recall_limit`、`fanout`、`match`、`variants`、`scope` 或 `timeout_ms`（`fields` 是本地展示参数，可以同时提供）。不要把 `install` 的返回字典传给 `search`。

`timeout_ms` 不改变 Python 脚本自身的执行期限；未传入时沿用网关 `search.request_timeout_ms`。预算到期会返回已完成来源的结果，并在结果对象标记 `"partial": true`；完整结果与正常空命中为 `"partial": false`。没有可用结果且预算耗尽时抛出 `SEARCH_TIMEOUT`，各源在预算内正常返回空结果仍是正常空命中。按 `search_id` 读取后续页沿用首次搜索保存的快照与 `partial` 标记。

带分页元数据的返回对象形如：

```python
{
    "search_id": "...",    # 翻页 ID，7 天内有效；过期后继续翻页抛出异常，不静默重查
    "page": 1,             # 当前页码
    "page_size": 5,        # 每页数量
    "total": 12,           # 总命中数
    "total_pages": 3,      # 总页数
    "answers": [],         # 直接回答；仅第一页携带来源展示元数据
    "corrections": [],     # 拼写纠正
    "suggestions": [],     # 搜索建议
    "infoboxes": [],       # 信息框
    "results": [...],      # 当前页候选列表
    "partial": False,      # 部分源失败/未完成或预算耗尽时为 True；正常空命中为 False，翻页沿用同一标记
    "warnings": [...],     # 部分成功/结果提示；仅存在提示时为非空字符串数组，无提示时省略该键
}
```

`warnings` 在存在部分成功或结果提示（如部分源失败、预算耗尽、`site:` 约束）时为非空字符串数组，无提示时省略该键；首次、显式 `page` 与 `fields` 投影均保留，翻页读取沿用首次保存的提示。

`answers`、`corrections`、`suggestions`、`infoboxes` 是第一页顶层的已校验展示元数据数组，未提供时为空数组；第一页快照跨重启保留这些字段。后续页不重复附加内容，四项均为空数组；逐条展示对齐（`display.items`）、内部调度与诊断字段不会暴露。

每页候选使用同一份扁平公开投影；分页快照在写入前即完成该投影，跨页、重启及显式 `page` 读取都保留相同字段：

```python
{
    "ref": "...",              # 必填，供 resolve 使用的对象引用
    "title": "...",            # 网页为展示标题，无值为 None
    "url": "...",              # 网页地址，对象等无值为 None
    "text": "...",             # 网页摘要取自展示信息（不把标题再拼入）；对象保留原 text；无值为 None
    "sources": ["source-id"],  # 始终为字符串数组，单来源也是数组；真实网关来源 ID 稳定去重，缺失为 []
    "engines": ["engine"],     # 始终为字符串数组；底层引擎标签稳定去重，缺失为 []
    "score": 0.0,              # 与展示的 fusionScore ?? score 一致，无值为 None
    "published_at": "...",     # 展示发布时间字符串，无值为 None
    "version": "...",          # 无值为 None
    "key": "...",              # 无值为 None
    # 可选字段：
    "range": [1, 3],           # 仅有效非零二元行范围；0–0 默认完全省略
    "image_url": "...",        # 以下图像专属字段仅在存在时输出，普通网页可省略
    "thumbnail_url": "...",
    "resolution": "800x600",
    "image_format": "png",
    "image_source": "bing",
}
```

候选中的内部字段（如来源追踪、展示对象或重排细节）不会暴露给 Python。`sources` 始终来自真实网关来源 ID，不使用 `source_id` 或 `engines` 代替。`range` 的 0–0 仅是内部默认值，默认输出中不出现该键；显式 `fields=["range"]` 选中缺失范围时返回 `None`。完整返回候选的 `version` 可为 `None`，可直接传给 `fetch`、`resolve` 或 `search(..., scope=...)`；显式传入 `version=None` 的普通映射仍按原规则拒绝。`fields` 投影只包含指定键，缺失字段为 `None`，例如：

```python
for row in search("Python", fields=["title", "url"]):
    print(row["title"], row["url"])
```

结果对象支持按当前页操作：`result["results"]` 取当前页候选，`len(rows)`、`bool(rows)`、`rows[0]` 与 `rows[1:3]` 切片都针对当前页；`json.dumps(result)` 可正确序列化当前页与分页元数据。结果对象也可以直接传给 `fuzzy_search`、`fuzzy_match` 与 `resolve(..., candidates=rows)`，按当前页候选处理，不会把元数据误当成关系映射。

直接迭代结果对象会按需逐页读取全部命中：`limit` 是每页数量；`break` 会立即停止且不预读下一页；后续页只按原 `search_id` 读取已保存的分页快照（保留 7 天、跨重启），不重新执行搜索。原始空结果、末页和过期异常都不会静默重查。显式 `page` 的结果默认只迭代该指定页。分页快照保存的是公开候选投影，所以后续页和重启后仍保留标题、摘要、来源、URL、时间、评分、`engines` 与图像字段；`fields` 投影在每次读取本地应用，跨页保持相同字段集合与顺序。

```python
for row in search("关键词", limit=5):
    print(row["ref"])
```

只读取指定页而不从头迭代：先保留上一页结果中的 `search_id`，再调用 `search(search_id, page=2)`；此时只返回该页并只迭代该页，并可直接与 `fields` 组合：`search(search_id, page=2, fields=["title", "url"])`。省略 `page` 时始终执行新搜索，即使 `query` 是搜索 ID。没有分页元数据的旧版桥接响应仍保持原候选列表（同样支持 `fields` 本地投影）。

### `fetch(target, *, offset=0, max_chars=None, render=None, **kwargs)`

`fetch` 的公开参数名为 `target`，支持位置参数或 `target=` 关键字；旧 `url=` 不保留别名并会报错。`target` 可以是普通 HTTP(S) URL 字符串、对象引用（如 `book@123` 或 `web@...`）或候选映射（如 `fetch(rows[0])`）；普通 URL 内部仍以 `url` 字段桥接。

直接传入 HTTP(S) URL 时按[抓取选源规则](fetch-plugin-contract.md#普通-url-的选源与回退)分发，路径或查询中的 `@` 不改变分发。已加载的平台插件可以用 MCP、HTTP 接口或本机 CLI 完成抓取；没有平台插件接管时，网关按 `fetch.distribution` 依次尝试启用的原生商业抓取源 `native:tavily` / `native:firecrawl`，最后使用内置 Web 抓取兜底。返回后端 `FetchOutcome`（含 `ok: true` 与 `text`），失败时抛出 `RuntimeError`。普通 URL 自动选源，结果用 `source` 公开实际使用的来源 ID，并带 `url`。

普通 URL 抓取还支持 `render`：`auto`（默认，正文为空或疑似 JS 时自动升级）、`always`（强制渲染）、`never`（不渲染），与 MCP 一致；仅普通 URL 有效，对象读取路径不接受 `render`。

普通 URL 抓取与 `web@` 引用支持 `max_chars` 与 `offset`：`max_chars` 是 1-200000 的正整数，按 Unicode 码点截取输出；`offset` 是 0 到 9007199254740991 的非负安全整数，默认 0，表示从当次 URL 返回文本的第 `offset` 个码点开始读取。成功结果可含 `source`、`url`、`offset`、`next_offset`、`truncated`：有下一段时 `next_offset` 为下一段起点，可直接作为下一次 `offset`；没有后续（含已到末尾）时为 `None`。`offset` 仅对当次 URL 返回文本定位，不引入 `fetch_id`、`page` 或持久化游标；页面内容更新可能改变文本长度或排版，使旧 `offset` 落到不同位置，此时应重新从 0 读取。其他对象读取路径保持原契约，不接受 `render`、`offset`、`max_chars`。

```python
first = fetch("https://example.com/article", render="never", max_chars=650)
print(first["source"], first["next_offset"])
print(first["text"][:500])
if first.get("next_offset") is not None:
    second = fetch("https://example.com/article", offset=first["next_offset"], max_chars=650)
```

普通 URL 的 `source` 可传精确 `sourceId` 或一条 `discover(tool="fetch")` 记录：插件 `sourceId` 沿用旧规则（必须已注册、启用且匹配 URL，失败只尝试其他匹配插件，不回退原生源或内置 Web；未知/禁用/不匹配报 `FETCH_SOURCE_INVALID`）；显式 `native:tavily` / `native:firecrawl` 时该源未知、禁用或不可用（含额度耗尽）报 `FETCH_SOURCE_INVALID`，不出站也不回退；有效时优先使用该原生源，执行失败后按分发顺序尝试其余可用原生源并由内置 Web 兜底；显式 `source="builtin:web"` 只用内置 Web 抓取。禁用原生源不出现在 `discover(tool="fetch")` 结果中；缺凭据或配额耗尽/冷却中的源暂不可用（`available: false`），自动链路会跳过。原生成功不写 Web 通用缓存，回退 Web 成功沿用 Web 缓存；配置与顺序见[使用指南](usage.md)。

```python
# 假设已安装且启用了能抓取该 URL 的 example-fetch 插件
record = next(r for r in discover("example-fetch", tool="fetch", match="exact")
              if r["sourceId"] == "example-fetch")
result = fetch("https://example.com/", source=record)
print(result["text"])
for code, count in result.get("errorCounts", {}).items():
    print(f"{code} × {count}")
```

回退成功（含插件回退、原生源回退或 Web 兜底）只在正文外附加 `errorCounts`，正文 `text` 不混入错误信息，不列来源失败详情；全部失败时异常消息按尝试顺序列出各来源的 ID、错误码和原因。所有尝试共用调用方取消与 `fetch.timeout_ms` 整次总期限，原生源自身 `timeout_ms` 默认 5000 ms 且不能延长总期限。

传入 `namespace@address`（如 `book@123`、`web@https://...`）、候选映射（如 search 返回的 `rows[0]`）或指定模糊候选时复用 `resolve` 的参数与返回契约，包括版本检查；也可写 `fetch(target=...)`。对象读取失败不回退到 URL 抓取。`web@` 引用（字符串或候选映射中的 `ref`，如 `fetch("web@https://example.org/", offset=..., max_chars=...)`、`fetch({"ref": "web@https://example.org/"}, max_chars=...)`）走保留的 `web@` 对象路径，直达内置 Web 抓取，跳过 URL 插件与原生商业抓取，并拒绝 `source` 覆盖与 `render` 参数；结果同样公开实际 `source`、`url`、`offset`、`next_offset` 与 `truncated`，网关先做去重，`data` 不重复携带与 `text` 相同的网页正文，其余结构化字段保留。建议按需打印 `result["text"][:500]`，避免直接打印整份结果时重复输出正文。其他适配器对象保持原契约。

### `resolve(ref, **kwargs)`

可直接传入 `search` 的单个命中、`resolve` 已读取的对象、`publish` 的返回值或 `xxx@xxx` 字符串。传入映射时只读取 `ref` 和可选的 `version`，额外字段留在 Python 进程内；完整 search 候选的 `version=None` 表示无版本并按未提供处理，显式指定不同版本会报错。返回的是重新读取的对象，`file@` 返回元数据而非文件字节。

| 参数 | 类型 | 必填 | 约束 |
| --- | --- | --- | --- |
| `ref` | `str` 或 `Mapping` | 是 | 非空白引用字符串，或含该引用的映射 |
| `version` | `str` | 否 | 非空字符串；指定后必须与对象版本精确匹配 |
| `offset` | `int` | 否 | 仅 `web@` 引用有效；规则同 `fetch` 的 `offset` |
| `max_chars` | `int` | 否 | 仅 `web@` 引用有效；规则同 `fetch` 的 `max_chars` |

成功时返回 `FetchResolveOutcome` 对象：

```python
{
    "ok": True,
    "ref": "插件ID@地址",
    "type": "对象类型",
    "data": ...,           # 插件返回的对象数据
    "version": "...",      # 可选，对象版本
    "text": "...",         # 文本表示
}
```

`web@` 引用直达内置 Web 抓取（不经过 URL 插件或原生商业抓取，拒绝 `source` 覆盖），除上述字段外还可返回 `source`（实际使用的内置来源 ID）、`url`、`offset`、`next_offset`、`truncated`；`next_offset` 为 `None` 表示没有下一段。网关先做去重，`data` 不重复携带与 `text` 相同的网页正文，其余结构化字段保留；建议按需打印 `web["text"][:500]`。普通 URL 自动选源请使用 `fetch()`。其他对象适配器契约不变。

```python
web = resolve("web@https://example.com/article", offset=0, max_chars=650)
print(web["source"], web["next_offset"])
print(web["text"][:500])
```

失败时抛出 `RuntimeError`；带稳定错误码时为 `AsgError`，可直接读取 `exc.code`（例如 `OBJECT_NOT_FOUND`、`OBJECT_VERSION_MISMATCH`）。指定 `version` 但对象版本不匹配会失败，不会静默改读其他版本。

显式传入 `resolve('近似标题', match='fuzzy', candidates=hits)` 时，先在本次提供的候选中匹配，选定后只向网关发送原对象引用和版本。没有候选或存在歧义时，请先用 `fuzzy_search('近似标题', hits)` 查看匹配列表。候选匹配只在本次传入的候选中进行；搜索分页快照仅按搜索 ID 与显式 `page` 读取，不参与 `resolve` 或新搜索。源配额/轮换等运行状态由网关单独管理，见[使用指南](usage.md)。

### 从关联对象继续读取

对象可返回 `links` 映射；集合的 `data.items` 是引用记录列表。`next`、`prev` 仅在存在相邻页时提供。下面的 `root` 是调用方已有的、支持范围搜索的对象，`articles` 是示例插件声明的关系名：

```python
hits = search('数据库', scope=root, limit=5)
page = fetch(root['links']['articles'])
for item in page['data']['items']:
    print(item['ref'], item.get('text', ''))
if 'next' in page.get('links', {}):
    following = resolve('next', match='fuzzy', candidates=page['links'])
    print(following['ref'])
```

模糊匹配映射时，关系名和记录的 `title`、`text`、`ref` 均可命中，返回原始值。不同记录最高分并列时单选失败；读取时精确引用优先。已知关系名也可直接用 `fetch(page['links']['next'])`。

### `publish(path, **kwargs)`

发布调用工作目录内的本地产物。

| 参数 | 类型 | 必填 | 约束 |
| --- | --- | --- | --- |
| `path` | `str` 或路径对象 | 是（位置参数） | 非空；`pathlib.Path` 等 `os.PathLike` 会转成字符串，`bytes` 按 UTF-8 解码 |

返回 `{ "ref": "file@<文件内容 SHA-256>" }`，SHA-256 为 64 位小写十六进制。只允许发布调用工作目录 cwd 内的常规文件；相对路径 `../outside.csv`、cwd 之外的绝对路径、符号链接和特殊文件都会被拒绝并抛出异常。文件大小还受配置项 `fetch.max_bytes` 限制。该检查是产物路径约束，不代表沙箱隔离。

## 示例：discover PDF

将 `--root` 指向配置根。内置 PDF 抓取能力不依赖任何搜索源：

```sh
ASG_PYTHON=python3 asg --root /path/to/configured-root python - <<'PY'
rows = discover("PDF", tool="fetch", match="exact", limit=10)
print(rows["page"], rows["page_size"], rows["total"], rows["total_pages"], len(rows))
for item in rows:
    print(item["sourceId"], item["displayName"], item["available"])
PY
```

结果应包含 `builtin:web`（启用原生商业抓取时也会包含对应 `native:*` 源，禁用原生源不会出现）。抓取记录可传给 `fetch` 的 `source`；只有 `tool="search"` 的来源 ID 可用于 `search` 的 `engines` 参数。`discover` 结果对象可读取 `results`/下标/`len`/`bool`/切片并序列化为 JSON；需要超过 50 条时直接迭代或显式传入 `page`。

## 示例：search → 按版本 resolve → 写 CSV → publish（仅标准库）

下面的脚本只依赖 Python 标准库（`csv`）和 `asg` 模块，不需要 `--with`；它在调用目录生成 `pdf-results.csv`，再通过 `publish` 发布并打印内容引用。需要配置根中存在可用的 PDF 相关搜索源，且命中的引用可被读取：

```python
import csv

query = "PDF"
found = discover(query, tool="search")
sources = [item for item in found if item["available"]]
if not sources:
    raise SystemExit("当前配置没有可用的 PDF 搜索源")

hits = search(query, engines=sources)
if not hits:
    raise SystemExit("未命中可读取的对象")

with open("pdf-results.csv", "w", encoding="utf-8", newline="") as handle:
    writer = csv.writer(handle)
    writer.writerow(["query", "ref", "type", "version", "text"])
    for hit in hits:
        obj = resolve(hit)  # 自动携带候选的版本
        writer.writerow([
            query,
            obj["ref"],
            obj.get("type", ""),
            obj.get("version", ""),
            obj.get("text", ""),
        ])

published = publish("pdf-results.csv")
print(published["ref"])
print(resolve(published)["version"])
```

保存为 `workflow.py` 后运行：

```sh
ASG_PYTHON=python3 asg --root /path/to/configured-root python workflow.py
```

脚本在调用目录读写 `pdf-results.csv`；`publish` 成功时输出形如 `file@<sha256>` 的引用。若脚本未捕获原子函数抛出的 `RuntimeError` 或其他 Python 异常，进程以非零退出码结束并在 stderr 报告错误。

## 示例：`--with` 生成 XLSX

下面的示例在外部解释器中显式指定 XlsxWriter 版本，演示位于 `-` 之前的 `--with`。使用发行包预装版本时可省略 `ASG_PYTHON=python3` 和 `--with 'xlsxwriter==3.3.6'`：

```sh
ASG_PYTHON=python3 asg --root /path/to/asg-root python --with 'xlsxwriter==3.3.6' - <<'PY'
import xlsxwriter

with xlsxwriter.Workbook("report.xlsx") as workbook:
    sheet = workbook.add_worksheet()
    sheet.write("A1", "value")
print("report.xlsx")
PY
```

`--root` 可以是空目录；生成的 `report.xlsx` 位于调用工作目录。多个依赖可重复传入 `--with`。

## MCP 接入：HTTP 与 stdio

- **HTTP**：沿用原有 Streamable HTTP 地址（默认 `http://127.0.0.1:3000/mcp`）。`tools/list` 在原有工具之外列出 `python`，直接用 `tools/call` 调用。已连接的客户端若缓存了旧工具列表，刷新列表即可。
- **stdio**：`asg python --mcp` 只列出 `python`，通过 stdin/stdout 交换按行分隔的 JSON-RPC，日志走 stderr。关闭 stdin 会结束整个服务。

客户端取消请求会终止对应脚本。脚本正常启动后，`stdout`、`stderr`、`exit_code` 作为 `structuredContent` 返回（无旧 `exitCode` 别名）；即使脚本以非零退出码结束（包括未捕获异常），仍返回 `isError: false` 的工具结果，文本会明确提示非零退出码，异常前的 `stdout` 仍可读取，traceback 保留在 `stderr`。只有解释器启动失败、引导或依赖准备失败、超时、取消、传输错误等工具失败才返回 `isError: true`。文本预览最多 4096 字符，结构化输出沿用上文每路 1 MiB 的字节上限；任一路超限时附带 `truncated: true`、`total_chars`、`returned_chars` 及各路截断统计，`total_chars` 是原始输出的完整字符数，`returned_chars` 是实际返回的标准输出与错误输出字符数之和。

`python` 参数：

| 参数 | 类型 | 必填 | 约束 |
| --- | --- | --- | --- |
| `code` | `string` | 是 | 要执行的 Python 源码 |
| `packages` | `string[]` | 否 | 元素规则与 `--with` 相同；省略时不安装依赖 |
| `timeout_ms` | 正整数 | 否 | 默认 300000（5 分钟），可按需调整；上限 2147483647（Node.js 定时器上限） |

每次调用启动新的 Python 解释器，变量和模块状态互不共享。HTTP/stdio 的 Node 宿主会保留已加载扩展与注册表，因此同一宿主后续脚本可立即使用前一个脚本安装并加载的新能力；已加载版本的更新或卸载需重启宿主或新开 CLI 进程后生效。HTTP 每次调用使用网关机器上的独立临时工作目录，调用结束后清理。需要保留文件时，在同一次执行中用 `print(publish(path)["ref"])` 将文件引用交给客户端。stdio 使用启动时的工作目录，配置根由 `--root` 决定。两者的依赖与缓存规则同 `--with`。

stdio 配置示例（仅示意启动程序与参数，字段名和结构以所用客户端文档为准）：

```json
{
  "command": "node",
  "args": ["/绝对路径/bin/asg.mjs", "python", "--mcp"]
}
```

需要指定配置根时，在 `python` 前加全局选项 `--root /路径`。工具参数示例：

```json
{
  "code": "with open('out.txt', 'w', encoding='utf-8') as f:\n    f.write('ok')\nprint(publish('out.txt')['ref'])",
  "timeout_ms": 60000
}
```

## 参考

- Python 官方文档：[Command line and environment](https://docs.python.org/3/using/cmdline.html)
- MCP 官方文档：[Transports — stdio](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports#stdio)
- pip 官方文档：[pip install](https://pip.pypa.io/en/stable/cli/pip_install/)、[Caching](https://pip.pypa.io/en/stable/topics/caching/)、[Repeatable Installs](https://pip.pypa.io/en/stable/topics/repeatable-installs/)
- 项目内契约：[网关协议](gateway-protocol.md)、[Extension V2 接口契约](extension-v2-contract.md)、[适配器仓库协议](adapter-repository-contract.md)、[适配器运行时契约](adapter-runtime-contract.md)
