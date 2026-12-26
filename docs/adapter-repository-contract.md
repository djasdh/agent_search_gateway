# Adapter Repository Protocol V1

> 本文定义静态适配器仓库的目录、元数据、校验与发布规则；自网关 0.7.0 起实现本协议。运行时安装、加载与调用语义见 [Adapter Runtime Contract V1](adapter-runtime-contract.md)。

## 1. 范围、标识与消费端配置

静态仓库可为 GitHub 仓库、HTTPS 静态站点或本地目录，只提供不可变文件与索引，不提供动态服务端。生产端项目（`asg-adapters`）或网关项目尚未发布到 GitHub 时，可先用本地目录作为 `type: local` 仓库验证；发布后再使用 GitHub/HTTPS 来源。

V1 分发 [Extension V2](extension-v2-contract.md) 插件。仓库按业务能力建立索引，插件自行决定使用哪些上游接口。官方工厂目前只生成 MCP 适配器，第三方仓库也可以发布 HTTP、CLI 等实现。

| 名称 | 规则 |
| --- | --- |
| 消费端仓库名 | `^[a-z][a-z0-9_-]{0,31}$`，用于 `discover(..., repository=...)`、`install()` 的 `[repo:]adapterId` 与安装收据 |
| 内置官方仓库 | 消费端名固定为 `official`，来源固定为 `github:djasdh/asg-adapters` 的 `main`；每次安装内部解析为不可变提交 SHA |
| `adapterId` | 网关 `src/extensions/manifest.ts` 的 V2 ID 规则 `^[a-z0-9][a-z0-9._-]{1,62}[a-z0-9]$`，并排除保留命名空间 `web`、`file`；必须等于 `asg-extension.json.id` 与目录名 |
| 安装引用 | 精确写为 `[repo:]adapterId`；省略 `repo` 时为 `official`；不发生模糊匹配或按别名安装 |
| 运行时对象引用 | `adapterId@address`；网关按第一个 `@` 分发 |
| 搜索源 ID | 独立于 `adapterId`（例如 `gateway.search:<name>` 或配置实例键），不得当作安装 ID |

消费端仓库配置位于**独立文件** `<root>/repositories.yaml`，不是 `gateway.yaml` 的顶层字段：

```yaml
version: 1
repositories:
  official:                 # 内置项；可显式 enabled: false，但不能改源
    type: github
    repo: djasdh/asg-adapters
    ref: main
    enabled: true
  team:
    type: https
    url: https://example.invalid/asg-adapters
    enabled: true
  local:
    type: local
    path: /path/to/asg-adapters
    enabled: true
```

- `version` 必须为 `1`；顶层只允许 `version` 与 `repositories`；仓库名必须符合消费端规则，仓库项必须声明 `type`；`enabled` 缺省为 `true`。
- 不支持的 `version`、未知顶层/仓库字段、非法类型或字段缺失均报 `REPOSITORY_INVALID`。
- `github`：`repo` 为 `owner/name`，`ref` 为分支、标签或提交；`https`：`url` 为仓库根 URL；`local`：`path` 为本地目录（相对路径相对于配置根）。
- 未配置 `official` 时使用内置定义；`official` 不允许改为其他仓库。未启用仓库不参与 `discover(repository=True)`；显式指定已禁用仓库（包括安装默认 `official`）报 `REPOSITORY_NOT_FOUND`。
- 同一仓库别名若在配置中指向不同 origin（`github` 的 `repo`、`https` 的 `url`、`local` 的 `path`），不得视为同一来源；安装时按来源冲突处理。

## 2. 仓库布局

```text
<repository>/
├── repository.json
├── catalog/
│   └── index.json
└── adapters/
    └── <adapterId>/
        ├── adapter.json           # 必选，安装元数据
        ├── asg-extension.json     # 必选，安装文件，V2 manifest
        ├── index.mjs              # 必选，安装文件，entry 固定为 index.mjs
        ├── gateway.yaml           # 仅当 manifest.services 含 mcp 时安装，定义私有 MCP 来源
        ├── README.md              # 可选，不安装
        ├── verification.json      # 可选，不安装
        └── generation.json        # 可选，不安装
```

- 纯配置型来源暂不收录为 V1 包；V1 仅收录 `kind: "extension"` 的包。
- 路径均为相对仓库根的 POSIX 路径；禁止绝对路径、`..`、路径逃逸与符号链接。
- 所有摘要按精确文件字节计算，不得重新格式化 JSON/YAML 后再计算。

### 2.1 `repository.json`

```json
{
  "schema_version": 1,
  "name": "ASG Adapters Official",
  "description": "可选的仓库说明",
  "catalog": "catalog/index.json"
}
```

- `schema_version` 必须为 `1`；`name` 非空；`description` 可选；`catalog` 必须为 `"catalog/index.json"`。
- 文件缺失、schema 不支持或引用路径不存在报 `REPOSITORY_INVALID`。

### 2.2 `catalog/index.json`

顶层为 JSON 数组，仓库内 `adapterId` 唯一。

保留字段：`adapterId`、`platforms`、`domain?`、`repo?`、`url?`、`objects`、`status`。
增强字段：`version`、`name`、`description?`、`aliases?`、`gatewayMin`、`packageSha256`、`requires`、`capabilities`。

| 字段 | 类型 | 规则 |
| --- | --- | --- |
| `adapterId` | string | 按第 1 节 ID 规则 |
| `platforms` | string[] | 字符串数组，元素非空；可为空数组 |
| `domain?` | string | 业务垂域，非空字符串 |
| `repo?` | string | **上游**来源仓库（如 `owner/name`），不是安装来源 |
| `url?` | string | **上游**项目地址，不是安装来源 |
| `objects` | string[] | 与 manifest `objects[].type` 一致；无对象时为 `[]` |
| `status` | enum | 业务实测：`passed` / `partial` / `failed` / `untested`；不是结构校验结果 |
| `version` | string | 与 `adapter.json`、`asg-extension.json` 一致；遵循 [Semantic Versioning 2.0.0](https://semver.org/) 且匹配网关 `EXTENSION_VERSION_RE` |
| `name` | string | 展示名，与 manifest `name` 一致 |
| `description?` | string | 展示说明 |
| `aliases?` | string[] | 仅用于发现检索，不参与精确安装 ID 解析 |
| `gatewayMin` | string | 兼容的最低网关版本，与 `adapter.json.gateway_min` 一致 |
| `packageSha256` | string | `adapter.json` 原始 UTF-8 字节的 SHA-256，64 位小写十六进制 |
| `requires` | object | 与 `adapter.json.requires` 一致：`{"commands": string[], "credentials": string[]}` |
| `capabilities` | array | **非空**能力记录数组，形状沿用 `src/capabilities/catalog.ts` 的 `{tool, sourceId, capability}` |

`capabilities` 规则：

- 必须非空；只允许 `tool` 为 `search` / `object` / `fetch`。
- `search` 的 `sourceId` 与 `capability.category` 必须从正式能力目录（正式 ASG 的 `discover(tool="search")` 结果）提取，不得凭 manifest 或配置猜测；`capability` 必填 `category`、`requiresQuery`，可选 `description`、`aliases`、`examples`。
- `object` 的 `sourceId` 必须等于 `adapterId`；`capability` 必填 `type`、`searchable`，可选 `description`、`aliases`、`refSyntax`、`examples`（manifest 的 `ref_syntax` 转为 `refSyntax`）。`aliases` 来自对应的 `objects[].aliases`，是元素非空的字符串数组，仅供该对象发现；不写入顶层 `objects` 或适配器别名。旧索引可省略。引用参数的含义和来源写在 `description` 中，配合引用模板和实际示例说明。
- `fetch` 的 `capability` 必填 `name`，可选 `description`、`aliases`、`examples`。

示意条目（虚构示例，非现有产物）：

```json
[
  {
    "adapterId": "example-notes",
    "platforms": ["notes"],
    "domain": "productivity",
    "repo": "vendor/notes-mcp",
    "url": "https://github.com/vendor/notes-mcp",
    "objects": ["note"],
    "status": "passed",
    "version": "1.2.0",
    "name": "示例笔记",
    "description": "读取示例笔记对象与搜索能力。",
    "aliases": ["notes"],
    "gatewayMin": "0.7.0",
    "packageSha256": "<adapter.json 原始字节的 64 位小写 SHA-256>",
    "requires": {
      "commands": ["npx"],
      "credentials": ["NOTES_API_KEY"]
    },
    "capabilities": [
      {
        "tool": "object",
        "sourceId": "example-notes",
        "capability": {
          "type": "note",
          "searchable": false,
          "description": "读取一条笔记。id 是笔记编号，取自笔记搜索结果 ref 中 note= 后的值。",
          "aliases": ["笔记详情", "手记"],
          "refSyntax": "example-notes@note={id}",
          "examples": ["example-notes@note=42"]
        }
      },
      {
        "tool": "search",
        "sourceId": "gateway.search:example-notes",
        "capability": {
          "category": "general",
          "requiresQuery": true,
          "description": "笔记搜索",
          "aliases": ["notes"],
          "examples": ["周报"]
        }
      },
      {
        "tool": "fetch",
        "sourceId": "example-notes",
        "capability": {
          "name": "note",
          "description": "抓取笔记页面",
          "aliases": ["notes"],
          "examples": ["https://example.org/note/1"]
        }
      }
    ]
  }
]
```

### 2.3 `adapter.json`

以下示例对应使用 `mcp` 服务的插件。其他插件省略 `files` 中的 `gateway.yaml` 项。

```json
{
  "schema_version": 1,
  "id": "example-notes",
  "version": "1.2.0",
  "kind": "extension",
  "gateway_min": "0.7.0",
  "requires": {
    "commands": ["npx"],
    "credentials": ["NOTES_API_KEY"]
  },
  "files": {
    "asg-extension.json": "<该文件原始字节的 64 位小写 SHA-256>",
    "index.mjs": "<该文件原始字节的 64 位小写 SHA-256>",
    "gateway.yaml": "<该文件原始字节的 64 位小写 SHA-256>"
  }
}
```

- `schema_version` 必须为 `1`；`id` 按第 1 节规则；`version` 符合 SemVer 与 `EXTENSION_VERSION_RE`；`kind` 必须为 `"extension"`；`gateway_min` 为最低网关版本。
- `gateway_min` 按 SemVer 2.0.0 与网关版本比较。`0.7.0-rc.N` 候选版已支持 `0.7.0` 的 V1 协议，因此额外接受精确声明 `gateway_min: "0.7.0"` 的包。其他最低版本仍按实际发布版本判断，例如 `0.7.0-rc.1` 不接受要求 `0.7.0-rc.2` 或 `0.7.1` 的包。
- `requires` 必填对象，含 `commands` 与 `credentials` 两个字符串数组（可为空数组），元素非空且不重复；只声明名称，不得包含密钥值。
- `files` 必须包含 `asg-extension.json` 和 `index.mjs`。当且仅当 manifest 的 `services` 包含 `"mcp"`（包括与其他服务混用）时，必须另含 `gateway.yaml`。`services` 缺省、为空或仅含其他服务时只列前两个文件，不提供空 YAML 占位。不得声明其他键、路径或符号链接。每个值是对应文件原始字节的 64 位小写十六进制 SHA-256。
- V2 manifest 的 `entry` 固定为 `index.mjs`，`id` 与目录名一致，`api_version` 为 `2`。
- **入口必须独立**：`index.mjs` 不得相对/绝对导入仓库或本机其他模块，不得依赖未安装的辅助文件或符号链接。插件可以调用运行环境提供的外部命令，所需命令名列入 `requires.commands`。
- `adapter.json` 不属于 `files`，其原始字节摘要由目录索引 `packageSha256` 锁定；必须稳定产出，不含时间、耗时、验收环境等易变信息（键顺序与格式固定）。
- 安装目录只保存 `adapter.json` 元数据副本、`files` 声明的文件与宿主生成的 `.installation.json` 收据；`README.md`、`verification.json`、`generation.json` 可以存在于仓库，但不进入安装目录，不参与安装摘要校验。

## 3. 消费端解析与校验

### 3.1 来源快照与校验

- **GitHub 提交解析**：仅在需要读取仓库时才把 `ref` 解析为单个提交 SHA；本次读取的 `repository.json`、索引与包文件都从该提交读取，不混用提交；安装收据的 `revision` 为该 40 位小写提交 SHA。无需读取仓库的离线复用不解析提交。提交锁定只服务本次读取，不跨发现/安装或跨仓库共享；发现记录只绑定 `packageSha256`，不绑定提交；无关仓库提交变化或失败不影响已安装包复用或其他仓库结果。
- **摘要校验（所有来源一致）**：先以索引 `packageSha256` 校验 `adapter.json` 原始字节，再按 `adapter.json.files` 读取并逐个校验文件原始字节，核对文件集合与 manifest 的服务声明一致；不得以提交锁定、HTTP 200 或文件存在代替摘要。
- 索引/元数据缓存必须原子写入；刷新失败保留上一份有效旧版，不得截断或半写覆盖。没有有效缓存且源不可用报 `REPOSITORY_UNAVAILABLE`；缓存结构损坏报 `REPOSITORY_INVALID`。
- 安装重新解析索引得到的 `packageSha256` 与发现记录不一致报 `ADAPTER_SNAPSHOT_CHANGED`；文件摘要/集合/路径/符号链接或 manifest/entry 身份不符报 `ADAPTER_INTEGRITY_FAILED`；包 `schema_version`/`kind`/`gateway_min` 不兼容报 `ADAPTER_INCOMPATIBLE`（`gateway_min` 兼容规则见 2.3）。

### 3.2 结构校验与业务实测状态

生产端发布前必须通过正式 ASG 校验（真实 manifest 解析、真实网关加载与运行验证，并从正式能力目录提取 `capabilities`），不能以本地静态检查替代。

- **结构失败**：`repository.json`、`adapter.json`、`files` 摘要、`capabilities` 非空与来源、入口独立性、manifest、`gateway.yaml`、导出、路径或兼容版本不满足契约。结构失败不得进入 `catalog/index.json`，不得发布为可安装包。
- **业务实测状态**：`status` 只表达真实 ASG 验收结果，区分 `passed`、`partial`、`failed`、`untested`。缺少凭据或上游不可用等未实测可为 `untested` / `partial`，不是结构失败；消费端不得将 `status` 当作完整性或安全性保证。
- `verification.json`、`generation.json` 可保存验收/生成细节，但不参与安装。生产端按 `adapterId`、`version`、`packageSha256` 识别受测包，换包后不得沿用旧包的验收结论；没有对应验收证据的新包为 `untested`。易变时间信息不得写入 `adapter.json` 或要求摘要稳定的包文件。

### 3.3 发布顺序

1. 固定并校验包文件；生成稳定 `adapter.json`，计算 `packageSha256` 并更新目录条目。
2. 发布 `repository.json`。
3. 写入 `adapters/<id>/` 下全部必选文件与可选文档文件。
4. 最后更新 `catalog/index.json`，避免索引引用尚不存在的安装文件。
5. GitHub 以单个提交完成变更；HTTPS/local 非原子发布，消费端在摘要不符时拒绝安装并重试，不得接受旧索引与新文件拼接。

包内容变化必须提高 `version`，不得在同一 `adapterId`/`version` 下用不同字节覆盖已发布包。

### 3.4 与既有安装的兼容

- V1 仓库安装与旧 V2、旧 GitHub Release 安装并存；旧目录没有 `.installation.json` 收据时继续按既有兼容规则加载并使用主配置，V1 安装不得静默覆盖无收据目录。
- 生产端 `asg-adapters` 的 `factory` 工具链须按本协议生成 `repository.json`、稳定的 `adapter.json`、入口单文件及增强字段目录索引；`adapter.json` 与 `repository.json` 不得包含易变信息。
- 生产端发布前的结构校验与业务实测必须通过正式 ASG 验证（真实 manifest 解析、真实网关加载与运行验证，并从正式能力目录提取 `capabilities`），静态语法检查不能替代。
- 仓库缓存与安装失败保留上一份有效数据；消费端不以 HTTP 200、提交锁定或文件存在代替摘要校验。
