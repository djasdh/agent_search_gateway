import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createServer as createHttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Logger } from "../src/logger.js";
import {
  closeGatewayRuntime,
  createServer,
  startHttpServer,
} from "../src/server.js";
import type { Settings } from "../src/settings/index.js";
import { makeSecrets, makeSettings } from "./helpers/settings.js";

const silentLogger = new Logger("error");
const downloadDir = mkdtempSync(join(tmpdir(), "gw-health-"));

interface HealthBody {
  searxng?: { status?: string; error?: string };
  flaresolverr: { status?: string; error?: string };
  embedding?: { status?: string; model?: string; dim?: number };
  corpus?: unknown;
}

const probePaths: string[] = [];
const MOCK = {
  up: createHttpServer((req, res) => {
    probePaths.push(req.url ?? "");
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end("<html><body>ok</body></html>");
  }),
  down: createHttpServer((_req, res) => {
    res.destroy(); // 模拟不可达
  }),
};

let upPort = 0;
let downPort = 0;

beforeAll(async () => {
  await new Promise<void>((r) => MOCK.up.listen(0, "127.0.0.1", r));
  await new Promise<void>((r) => MOCK.down.listen(0, "127.0.0.1", r));
  upPort = (MOCK.up.address() as AddressInfo).port;
  downPort = (MOCK.down.address() as AddressInfo).port;
});

afterAll(async () => {
  MOCK.up.close();
  MOCK.down.close();
  rmSync(downloadDir, { recursive: true, force: true });
});

afterEach(async () => {
  vi.unstubAllGlobals();
  await closeGatewayRuntime();
});

function makeConfig(searxngUrl: string, fsPort: number): Settings {
  return makeSettings({
    gateway: { port: 0 },
    fetch: { download_dir: downloadDir },
    ad_filter: { enabled: false, level: "off" },
    search: {
      sources: {
        web: { type: "searxng", url: searxngUrl, timeout_ms: 5000 },
      },
    },
    flaresolverr: { url: `http://127.0.0.1:${fsPort}` },
  });
}

function makeEmbeddingDownConfig(): Settings {
  return makeSettings({
    gateway: { port: 0 },
    fetch: { download_dir: downloadDir },
    ad_filter: { enabled: false, level: "off" },
    search: {
      sources: {
        web: {
          type: "searxng",
          url: `http://127.0.0.1:${upPort}`,
          timeout_ms: 5000,
        },
      },
    },
    flaresolverr: { url: `http://127.0.0.1:${upPort}` },
    embedding: {
      enabled: true,
      provider: "openai",
      base_url: `http://127.0.0.1:${downPort}`,
      model: "BAAI/bge-m3",
      timeout_ms: 500,
    },
  });
}

async function readHealth(settings: Settings): Promise<HealthBody> {
  const nativeFetch = globalThis.fetch.bind(globalThis);
  await closeGatewayRuntime();
  const http = await startHttpServer({ settings, secrets: makeSecrets(), logger: silentLogger }, createServer);
  const { port } = new URL(http.url);
  try {
    const res = await nativeFetch(`http://127.0.0.1:${port}/health`);
    expect(res.status).toBe(200);
    return (await res.json()) as HealthBody;
  } finally {
    await http.close();
  }
}

describe("健康检查（GET /health）", () => {
  it("仅配置 search.sources 中的显式 SearXNG 源时才探测该地址", async () => {
    probePaths.length = 0;
    const h = await readHealth(makeConfig(`http://127.0.0.1:${upPort}`, downPort));
    expect(probePaths.length).toBeGreaterThan(0);
    expect(h.searxng?.status).toBe("up");
    expect(h.flaresolverr.status).toBe("down");
  });

  it("两后端均 up 时报告 up", async () => {
    const h = await readHealth(makeConfig(`http://127.0.0.1:${upPort}`, upPort));
    expect(h.searxng?.status).toBe("up");
    expect(h.flaresolverr.status).toBe("up");
  });

  it("未配置任何搜索源时零探测：不访问默认 SearXNG 地址", async () => {
    const settings = makeSettings({
      gateway: { port: 0 },
      fetch: { download_dir: downloadDir },
      ad_filter: { enabled: false, level: "off" },
      flaresolverr: { url: `http://127.0.0.1:${upPort}` },
      embedding: { enabled: false },
    });
    const nativeFetch = globalThis.fetch.bind(globalThis);
    const urls: string[] = [];
    vi.stubGlobal("fetch", (input: string | URL | Request, init?: RequestInit) => {
      urls.push(String(input));
      return nativeFetch(input, init);
    });
    await closeGatewayRuntime();
    const http = await startHttpServer({ settings, secrets: makeSecrets(), logger: silentLogger }, createServer);
    const { port } = new URL(http.url);
    try {
      const res = await nativeFetch(`http://127.0.0.1:${port}/health`);
      expect(res.status).toBe(200);
      const h = (await res.json()) as HealthBody;
      expect(urls.some((url) => url.includes(":8888"))).toBe(false);
      expect(h.searxng?.status).not.toBe("up");
    } finally {
      await http.close();
    }
  });

  it("后端不可达时报告 down 且带错误信息", async () => {
    const h = await readHealth(makeConfig(`http://127.0.0.1:${downPort}`, downPort));
    expect(h.searxng?.status).toBe("down");
    expect(h.flaresolverr.status).toBe("down");
    expect(h.searxng?.error).toBeTruthy();
  });

  it("混合情况分别报告", async () => {
    const h = await readHealth(makeConfig(`http://127.0.0.1:${downPort}`, upPort));
    expect(h.searxng?.status).toBe("down");
    expect(h.flaresolverr.status).toBe("up");
  });

  it("embedding 启用但不可达时报告 down 且不包含 corpus", async () => {
    const h = await readHealth(makeEmbeddingDownConfig());
    expect(h.embedding?.status).toBe("down");
    expect("corpus" in h).toBe(false);
  });
});
