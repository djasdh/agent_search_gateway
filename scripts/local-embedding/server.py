"""仅在本机提供 ASG 所需的 OpenAI 浮点向量接口。"""

import argparse
import json
import os
import re
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

import numpy as np
import onnxruntime as ort
from tokenizers import Tokenizer


MODEL = "intfloat/multilingual-e5-small"
DIM = 384
MAX_BODY = 512 * 1024
MAX_INPUTS = 32
MAX_CHARS = 4096
BATCH_SIZE = 16


class Encoder:
    def __init__(self, directory: Path, threads: int):
        self.tokenizer = Tokenizer.from_file(str(directory / "tokenizer.json"))
        self.tokenizer.enable_truncation(256)
        self.tokenizer.enable_padding(pad_id=1, pad_token="<pad>")
        options = ort.SessionOptions()
        options.intra_op_num_threads = threads
        self.session = ort.InferenceSession(
            str(directory / "model_qint8_avx512_vnni.onnx"),
            sess_options=options,
            providers=["CPUExecutionProvider"],
        )

    def embed(self, texts: list[str]) -> dict:
        # ASG 已按模型添加前缀，原样分批编码并保留全局下标。
        data = []
        tokens = 0
        for start in range(0, len(texts), BATCH_SIZE):
            batch = self.tokenizer.encode_batch(texts[start:start + BATCH_SIZE])
            ids = np.asarray([item.ids for item in batch], dtype=np.int64)
            mask = np.asarray([item.attention_mask for item in batch], dtype=np.int64)
            tokens += int(mask.sum())
            (hidden,) = self.session.run(["last_hidden_state"], {
                "input_ids": ids,
                "attention_mask": mask,
                "token_type_ids": np.zeros_like(ids),
            })
            # L2 归一化会抵消均值分母，因此只需求非填充位置之和。
            pooled = (hidden * mask[..., None].astype(np.float32)).sum(axis=1)
            norms = np.linalg.norm(pooled, axis=1, keepdims=True)
            if pooled.shape != (len(batch), DIM) or not np.isfinite(norms).all() or (norms == 0).any():
                raise ValueError("模型输出维度或范数异常")
            for index, vector in enumerate(pooled / norms, start):
                data.append({"object": "embedding", "index": index, "embedding": vector.tolist()})
        return {
            "object": "list", "model": MODEL, "data": data,
            "usage": {"prompt_tokens": tokens, "total_tokens": tokens},
        }


class Handler(BaseHTTPRequestHandler):
    timeout = 5
    encoder: Encoder

    def reply(self, status: int, payload: dict):
        body = json.dumps(payload, allow_nan=False, separators=(",", ":")).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def error(self, status: int, message: str):
        self.reply(status, {"error": {"message": message}})

    def do_GET(self):
        if self.path != "/health":
            return self.error(404, "路径不存在")
        self.reply(200, {"status": "ok", "model": MODEL, "dim": DIM})

    def do_POST(self):
        if self.path != "/v1/embeddings":
            return self.error(404, "路径不存在")
        if self.headers.get_content_type() != "application/json":
            return self.error(415, "仅支持 application/json")
        if "Transfer-Encoding" in self.headers or len(self.headers.get_all("Content-Length", [])) != 1:
            return self.error(411, "需要唯一的 Content-Length，不支持分块传输")
        try:
            size = int(self.headers["Content-Length"])
            if size <= 0:
                return self.error(400, "请求长度无效")
            if size > MAX_BODY:
                return self.error(413, "请求体过大")
            request = json.loads(self.rfile.read(size).decode("utf-8"))
        except (ValueError, RecursionError):
            return self.error(400, "请求长度或 JSON 无效")
        if not isinstance(request, dict) or request.get("model") != MODEL:
            return self.error(400, f"仅支持 {MODEL}")
        if request.get("encoding_format", "float") != "float":
            return self.error(400, "仅支持 float 编码")
        texts = request.get("input")
        if isinstance(texts, str):
            texts = [texts]
        if not isinstance(texts, list) or not 1 <= len(texts) <= MAX_INPUTS:
            return self.error(400, f"input 需要 1 至 {MAX_INPUTS} 条文本")
        if any(not isinstance(t, str) or not t or len(t) > MAX_CHARS for t in texts):
            return self.error(400, f"每条文本需要 1 至 {MAX_CHARS} 个字符")
        if any(re.search(r"[\ud800-\udfff]", t) for t in texts):
            return self.error(400, "文本含未配对的 Unicode 代理项")
        try:
            result = self.encoder.embed(texts)
        except Exception as exc:
            self.log_error("推理失败：%s", type(exc).__name__)
            return self.error(500, "本地模型推理失败")
        self.reply(200, result)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--model-dir", required=True, type=Path, help="含模型与分词器的 onnx 目录")
    parser.add_argument("--port", type=int, default=18081)
    parser.add_argument("--threads", type=int, default=4, help="ONNX Runtime 算子内线程数")
    args = parser.parse_args()
    if args.threads < 1 or not 0 <= args.port <= 65535:
        parser.error("线程数须为正整数，端口须在 0 至 65535 之间")

    # 小批量分词无需额外创建与逻辑 CPU 等量的工作线程。
    os.environ["TOKENIZERS_PARALLELISM"] = "false"
    Handler.encoder = Encoder(args.model_dir, args.threads)
    Handler.encoder.embed(["probe"])
    # 单进程串行处理请求，避免多个推理批次同时占用内存。
    with HTTPServer(("127.0.0.1", args.port), Handler) as server:
        print(f"本地 E5 已就绪：http://127.0.0.1:{server.server_port}/v1", flush=True)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass


if __name__ == "__main__":
    main()
