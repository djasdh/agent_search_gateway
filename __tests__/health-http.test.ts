import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createServer as createHttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Logger } from "../src/logger.js";
import { closeGatewayRuntime, createServer, startHttpServer } from "../src/server.js";
import { makeSecrets, makeSettings } from "./helpers/settings.js";

const silentLogger = new Logger("error");

/** 本地假 embedding 服务：按输入条数返回固定维度向量。 */
const mockEmbedding = createHttpServer((req, res) => {
  let body = "";
  req.on("data", (chunk) => (body += chunk));
  req.on("end", () => {
    let inputs: string[] = [];
    try {
      const parsed = JSON.parse(body) as { input?: unknown };
      inputs = Array.isArray(parsed.input) ? parsed.input.map(String) : [];
    } catch {
      inputs = [];
    }
    res.setHeader("Content-Type", "application/json");
    res.end(
      JSON.stringify({
        data: inputs.map((_text, index) => ({ index, embedding: [0.1, 0.2, 0.3] })),
      }),
    );
  });
});

let embedPort = 0;

beforeAll(async () => {
  await new Promise<void>((resolve) => mockEmbedding.listen(0, "127.0.0.1", resolve));
  embedPort = (mockEmbedding.address() as AddressInfo).port;
});

afterAll(() => {
  mockEmbedding.close();
});

describe("GET /health 与 MCP health 共用语义层状态", () => {
  it("未配置搜索源时 GET /health 不探测默认 SearXNG 8888", async () => {
    const settings = makeSettings({
      gateway: { port: 0 },
      flaresolverr: { url: `http://127.0.0.1:${embedPort}` },
      embedding: { enabled: false },
      ad_filter: { enabled: false, level: "off" },
    });
    const nativeFetch = globalThis.fetch.bind(globalThis);
    const probed: string[] = [];
    vi.stubGlobal("fetch", (input: string | URL | Request, init?: RequestInit) => {
      probed.push(String(input));
      return nativeFetch(input, init);
    });
    const http = await startHttpServer(
      { settings, secrets: makeSecrets(), logger: silentLogger },
      createServer,
    );
    const { port } = new URL(http.url);
    try {
      const res = await nativeFetch(`http://127.0.0.1:${port}/health`);
      expect(res.status).toBe(200);
      const body = (await res.json()) as { searxng?: { status?: string } };
      expect(body.searxng?.status).not.toBe("up");
      expect(probed.some((url) => /:8888(\/|$)/.test(url))).toBe(false);
    } finally {
      await http.close();
      await closeGatewayRuntime();
      vi.unstubAllGlobals();
    }
  });

  it("embedding 启用且探针成功时报告 up（配置显式 search.sources）", async () => {
    const settings = makeSettings({
      gateway: { port: 0 },
      search: {
        sources: {
          web: {
            type: "searxng",
            url: `http://127.0.0.1:${embedPort}`,
            timeout_ms: 5000,
          },
        },
      },
      flaresolverr: { url: `http://127.0.0.1:${embedPort}` },
      embedding: {
        enabled: true,
        provider: "openai",
        base_url: `http://127.0.0.1:${embedPort}`,
        model: "BAAI/bge-m3",
        dim: 0,
        timeout_ms: 3000,
      },
      ad_filter: { enabled: false, level: "off" },
    });

    const http = await startHttpServer(
      { settings, secrets: makeSecrets(), logger: silentLogger },
      createServer,
    );
    const { port } = new URL(http.url);
    try {
      const res = await fetch(`http://127.0.0.1:${port}/health`);
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        embedding?: { status?: string; model?: string; dim?: number };
        corpus?: unknown;
      };
      expect(body.embedding).toEqual({ status: "up", model: "BAAI/bge-m3", dim: 3 });
      expect(body.corpus).toBeUndefined();
    } finally {
      await http.close();
      await closeGatewayRuntime();
    }
  });
});
