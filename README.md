# Agent Search Gateway

统一搜索/抓取网关：无状态多源搜索、能力发现与 V2 插件对象服务，CLI 入口为 `asg`。

## 文档

- [网关协议](docs/gateway-protocol.md)
- [扩展接口契约](docs/extension-v2-contract.md)
- [扩展开发](docs/extensions.md)
- [引擎 Provider 注册](docs/engine-provider.md)
- [抓取插件契约](docs/fetch-plugin-contract.md)
- [无状态搜索需求](docs/stateless-search-requirements.md)
- [回归检查](docs/testing.md)
- [Python 本地脚本（开发中）](docs/python.md)

## 开发中的 Python 本地脚本

当前 `dev` 分支正在开发 `asg python` 本地可信脚本入口，可通过 `discover`、`search`、`fetch`、`resolve`、`publish` 五个原子函数直接调用本地网关服务。解释器由 `ASG_PYTHON` 显式指定；该功能尚未发布，不包含 Python、依赖或插件的自动安装。它不是沙箱，也不新增 MCP 工具。使用方式、参数返回与示例见 [docs/python.md](docs/python.md)。
