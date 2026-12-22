import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { classifyMcpError } from "../src/engines/providers/mcp.js";
import { createMcpSourceService, McpServiceError } from "../src/extensions/mcp.js";

function causalError(
  message: string,
  cause: Error & { code?: string },
): Error {
  return new TypeError(message, { cause });
}

describe("MCP 上游错误分类诊断", () => {
  it("连接失败与读取超时可区分且标记可重试", () => {
    const refused = classifyMcpError(causalError(
      "fetch failed",
      Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }),
    ));
    expect(refused).toMatchObject({
      category: "network",
      retryable: true,
      networkStage: "connect",
    });

    const readTimeout = classifyMcpError(causalError(
      "fetch failed",
      Object.assign(new Error("Headers Timeout Error"), { code: "UND_ERR_HEADERS_TIMEOUT" }),
    ));
    expect(readTimeout).toMatchObject({
      category: "timeout",
      retryable: true,
      networkStage: "read",
    });
    expect(refused.category).not.toBe(readTimeout.category);

    const reset = classifyMcpError(causalError(
      "fetch failed",
      Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }),
    ));
    expect(reset).toMatchObject({
      category: "network",
      retryable: true,
      networkStage: "reset",
    });
  });

  it("未知原因保留为 unknown 而不是猜测协议错误或可重试", () => {
    const unknown = classifyMcpError(new Error("boom with raw secret token"));
    expect(unknown).toMatchObject({ category: "unknown" });
    expect(unknown.retryable).toBeUndefined();
    expect(unknown.networkStage).toBeUndefined();

    const unsafeCode = Object.assign(new Error("boom"), { code: "Bearer SECRET_TOKEN" });
    expect(classifyMcpError(unsafeCode)).toMatchObject({ category: "unknown" });
  });

  it("不可重试且有 Retry-After 时不提示等待重试", async () => {
    const server = createServer((req, res) => {
      req.resume();
      res.writeHead(401, {
        "content-type": "application/json",
        "retry-after": "30",
      });
      res.end('{"error":"unauthorized"}');
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    try {
      const { port } = server.address() as AddressInfo;
      const service = createMcpSourceService({
        vendor: {
          type: "mcp",
          transport: { type: "http", url: `http://127.0.0.1:${port}/mcp` },
          tool: "lookup",
          timeout_ms: 1000,
        },
      } as never);
      const failure = service.bind(new Set(["vendor"]), new AbortController().signal)
        .call("vendor", { q: "x" })
        .then(() => {
          throw new Error("预期 MCP 调用失败但实际成功");
        }, (error: unknown) => error);
      const error = await failure;
      expect(error).toBeInstanceOf(McpServiceError);
      expect(error).toMatchObject({
        code: "MCP_UPSTREAM",
        category: "authentication",
        status: 401,
        retryable: false,
        retryAfterMs: 30_000,
      });
      const message = (error as McpServiceError).message;
      expect(message).toContain("不可重试");
      expect(message).not.toContain("等待");
      expect(message).not.toContain("后重试");
    } finally {
      const closed = new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
      server.closeAllConnections?.();
      await closed;
    }
  });
});
