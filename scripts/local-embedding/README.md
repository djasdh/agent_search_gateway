# 本地 CPU 向量服务（可选）

用 ONNX Runtime 在 CPU 上运行 `intfloat/multilingual-e5-small` 的 INT8 模型，供 ASG 的 `openai` provider 调用。服务是独立进程，只监听 `127.0.0.1`，无需 API 密钥；启动和推理均使用本地文件。网关与服务需能通过同一个回环地址通信。

以下命令均从网关仓库根目录执行。

## 1. 准备运行环境

已有 Python 依赖和模型时直接跳到第 2 步。`--model-dir` 指向同时包含 `model_qint8_avx512_vnni.onnx` 和 `tokenizer.json` 的目录。

首次部署可在仓库外创建虚拟环境（Python 3.12 或更新版本，实测 3.14），单独安装本目录依赖。模型与 ONNX Runtime 使用 MIT 许可，Tokenizers 与 FlatBuffers 使用 Apache-2.0，NumPy 使用 BSD-3-Clause（含另行授权的组件）。

```sh
python3 -m venv "$HOME/.venvs/asg-e5"
. "$HOME/.venvs/asg-e5/bin/activate"
python -m pip install -r scripts/local-embedding/requirements.txt
```

如果尚无模型，从[官方 ONNX 目录](https://huggingface.co/intfloat/multilingual-e5-small/tree/main/onnx)取上述两个文件即可。已有 `hf` 命令时也可执行：

```sh
hf download intfloat/multilingual-e5-small \
  onnx/model_qint8_avx512_vnni.onnx onnx/tokenizer.json \
  --local-dir "$HOME/.cache/asg-e5"
```

## 2. 启动并检查服务

```sh
python scripts/local-embedding/server.py \
  --model-dir "$HOME/.cache/asg-e5/onnx" --port 18081 --threads 4
```

`--threads` 设置 ONNX 算子内线程数，默认 4。模型加载和一次真实推理成功后才开始监听。按 `Ctrl+C` 停止服务。另开终端检查就绪状态：

```sh
curl -fsS http://127.0.0.1:18081/health
```

应返回 `{"status":"ok","model":"intfloat/multilingual-e5-small","dim":384}`。`/health` 本身不执行推理。可直接请求向量接口，检查两条结果的下标及维度：

```sh
curl -fsS http://127.0.0.1:18081/v1/embeddings \
  -H 'Content-Type: application/json' \
  -d '{"model":"intfloat/multilingual-e5-small","input":["query: 北京在哪？","passage: 北京位于中国北方。"],"encoding_format":"float"}' \
  | python3 -c 'import json,sys; print([(x["index"],len(x["embedding"])) for x in json.load(sys.stdin)["data"]])'
```

预期为 `[(0, 384), (1, 384)]`。只有绕过网关直接调用时才需自行提供 E5 前缀。

## 3. 接入 ASG

在 `gateway.yaml` 中合并以下配置，然后启动或重启网关：

```yaml
embedding:
  enabled: true
  discovery: true
  provider: openai
  base_url: http://127.0.0.1:18081/v1
  model: intfloat/multilingual-e5-small
  dim: 384
  batch_size: 32
  concurrency: 1
  max_input_chars: 2000
  timeout_ms: 5000
```

- [网关 provider](../../src/search/embedding/provider.ts) 自动拼接 `/embeddings`，启动探针也通过此接口验证维度。[内置模型配置](../../src/search/embedding/profiles.ts) 已添加 `query: ` 和 `passage: `，无需设置前缀。服务对收到的文本原样分词。
- 服务串行处理请求，每次最多 32 条，内部每组最多 16 条。请求体上限 512 KiB，每条含前缀最多 4096 个字符。超大请求体返回 413，非法模型、输入或编码格式返回 400。若 CPU 较慢，先减小 `batch_size`，再按需增加 `timeout_ms`。
- [模型](https://huggingface.co/intfloat/multilingual-e5-small)最多支持 512 个 token；本服务为控制 CPU 开销截断到 256 个 token（含特殊标记），忽略填充位置后做均值池化等价的 L2 归一化。每条返回带 `index` 的 384 维浮点向量。

接口和运行时参考：[OpenAI Embeddings](https://developers.openai.com/api/reference/resources/embeddings/methods/create/)、[ONNX Runtime Python API](https://onnxruntime.ai/docs/api/python/api_summary.html)、[Tokenizers Python API](https://huggingface.co/docs/tokenizers/python/latest/api/reference.html)。
