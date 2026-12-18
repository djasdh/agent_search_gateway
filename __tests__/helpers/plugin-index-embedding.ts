import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

/** 受控 OpenAI 兼容 embedding HTTP 服务：固定维度向量映射，可切换探针失败并记录全部输入。 */
export interface EmbeddingRequest {
  model: string;
  inputs: string[];
}

export interface EmbeddingFixture {
  readonly baseUrl: string;
  readonly requests: EmbeddingRequest[];
  setFail(fail: boolean): void;
  close(): Promise<void>;
}

interface ServerState {
  fail: boolean;
  requests: EmbeddingRequest[];
}

const DIRECTIONS: ReadonlyArray<readonly [RegExp, readonly number[]]> = [
  [/第一条|alpha/, [1, 0, 0, 0]],
  [/第二条|beta/, [0, 1, 0, 0]],
  [/第三条|新版|gamma/, [0, 0, 1, 0]],
];

/** 把文本映射为可预测的 4 维向量，便于断言精确命中与语义排序。 */
function fixedVector(text: string): number[] {
  for (const [pattern, vector] of DIRECTIONS) {
    if (pattern.test(text)) return [...vector];
  }
  return [0, 0, 0, 1];
}

function parseInputs(value: unknown): string[] {
  if (!Array.isArray(value)) return [String(value ?? "")];
  return value.map((item) => String(item));
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json");
  res.end(JSON.stringify(body));
}

function handleEmbedding(body: string, state: ServerState, res: ServerResponse): void {
  let parsed: { model?: unknown; input?: unknown };
  try {
    parsed = JSON.parse(body) as { model?: unknown; input?: unknown };
  } catch {
    sendJson(res, 400, { error: "invalid json" });
    return;
  }
  const inputs = parseInputs(parsed.input);
  state.requests.push({ model: String(parsed.model ?? ""), inputs });
  if (state.fail) {
    sendJson(res, 500, { error: "embedding probe failed" });
    return;
  }
  const data = inputs.map((text, index) => ({ index, embedding: fixedVector(text) }));
  sendJson(res, 200, { data });
}

export async function startEmbeddingServer(): Promise<EmbeddingFixture> {
  const state: ServerState = { fail: false, requests: [] };
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk: Buffer) => { body += chunk.toString("utf8"); });
    req.on("end", () => handleEmbedding(body, state, res));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    get baseUrl() { return `http://127.0.0.1:${port}/v1`; },
    requests: state.requests,
    setFail(fail: boolean) { state.fail = fail; },
    close: () => new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    }),
  };
}
