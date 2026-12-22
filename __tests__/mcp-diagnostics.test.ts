import { describe, expect, it } from "vitest";
import { classifyMcpError } from "../src/engines/providers/mcp.js";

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
});
