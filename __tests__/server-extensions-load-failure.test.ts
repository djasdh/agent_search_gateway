import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeGatewayRuntime, createServer, startHttpServer } from "../src/server.js";
import { createSilentLogger } from "./helpers/logger.js";
import { makeSecrets, makeSettings } from "./helpers/settings.js";

interface LoaderCall {
  root: string;
  opts: Record<string, unknown>;
}

const { scanMock, loaderCalls } = vi.hoisted(() => ({
  scanMock: vi.fn(),
  loaderCalls: [] as LoaderCall[],
}));

// 仅替换正式 loader 的扫描边界，验证宿主加载失败处理；不触碰单个插件错误隔离。
vi.mock("../src/extensions/loader.js", () => ({
  ExtensionLoader: class {
    constructor(root: string, opts: Record<string, unknown> = {}) {
      loaderCalls.push({ root, opts });
    }

    scan() {
      return scanMock();
    }
  },
}));

const tempDirs: string[] = [];

function tempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), "asg-server-ext-load-failure-"));
  tempDirs.push(dir);
  return dir;
}

function makeConfig(root: string) {
  return makeSettings({
    gateway: { port: 0 },
    ad_filter: {
      enabled: false,
      level: "off",
      hosts_file: join(root, "hosts"),
    },
    browser: { enabled: false },
    embedding: { enabled: false },
    fetch: {
      download_dir: join(root, "downloads"),
      files_route: false,
    },
    plugin_cache: { enabled: false },
  });
}

function recordingLogger(): { logger: ReturnType<typeof createSilentLogger>; lines: string[] } {
  const lines: string[] = [];
  const logger = createSilentLogger();
  logger.warn = (message: string) => lines.push(message);
  logger.error = (message: string) => lines.push(message);
  logger.info = (message: string) => lines.push(message);
  return { logger, lines };
}

function emptyLoadedExtensions() {
  return { fetch: [], engines: [], objects: new Map(), errors: [] };
}

async function postInitialize(
  url: string,
  body: unknown,
  timeoutMs = 1500,
): Promise<{ status: number; text: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error("HTTP 初始化请求超时")), timeoutMs);
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Connection: "close",
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    return { status: response.status, text: await response.text() };
  } finally {
    clearTimeout(timer);
  }
}

const INITIALIZE_BODY = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "test", version: "1" },
  },
};

afterEach(async () => {
  await closeGatewayRuntime();
  scanMock.mockReset();
  loaderCalls.length = 0;
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("宿主扩展整体加载失败", () => {
  it("createServer 脱敏拒绝，不回退空注册表，并关闭本次扩展服务", async () => {
    const root = tempRoot();
    const secret = "host-extension-secret-7c1f";
    const cwd = process.cwd();
    const failure = new Error(`loader-boom ${cwd}/data/extensions token=${secret}`);
    scanMock.mockRejectedValueOnce(failure);
    const { logger, lines } = recordingLogger();

    let resolvedServer: unknown;
    let rejectedError: unknown;
    try {
      resolvedServer = await createServer(
        makeConfig(root),
        makeSecrets({ extensions: { demo: { token: secret } } }),
        logger,
      );
    } catch (error) {
      rejectedError = error;
    }

    expect(resolvedServer === undefined, "整体加载失败时不能回退到空注册表并返回 server").toBe(true);
    expect(loaderCalls).toHaveLength(1);
    expect(scanMock).toHaveBeenCalledTimes(1);
    expect(rejectedError).toBeInstanceOf(Error);
    const message = (rejectedError as Error).message;
    expect(message).toContain("loader-boom");
    expect(message).toContain("[REDACTED]");
    expect(message).not.toContain(secret);
    expect(message).not.toContain(cwd);
    expect(`${message}\n${(rejectedError as Error).stack ?? ""}`).not.toContain(secret);
    expect(`${message}\n${(rejectedError as Error).stack ?? ""}`).not.toContain(cwd);

    const logs = lines.join("\n");
    expect(logs).not.toContain(secret);
    expect(logs).not.toContain(cwd);

    expect(loaderCalls).toHaveLength(1);
    const services = loaderCalls[0]!.opts.services as {
      close: () => void;
      shutdown?: AbortSignal;
    };
    expect(services.shutdown?.aborted).toBe(true);
  });

  it("失败清理后下一次 createServer 会重新加载并正常返回", async () => {
    const root = tempRoot();
    const cwd = process.cwd();
    scanMock
      .mockRejectedValueOnce(new Error(`loader-boom ${cwd}/data/extensions`))
      .mockResolvedValueOnce(emptyLoadedExtensions());
    const { logger } = recordingLogger();
    const settings = makeConfig(root);
    const secrets = makeSecrets();

    let firstError: unknown;
    try {
      await createServer(settings, secrets, logger);
    } catch (error) {
      firstError = error;
    }
    expect(firstError).toBeInstanceOf(Error);

    const server = await createServer(settings, secrets, logger);
    expect(server).toBeDefined();
    expect(loaderCalls).toHaveLength(2);
    expect(scanMock).toHaveBeenCalledTimes(2);
  });

  it("startHttpServer 初始化失败返回 500 且不泄露敏感信息，下次初始化可重试", async () => {
    const root = tempRoot();
    const secret = "http-init-secret-4a8e";
    const cwd = process.cwd();
    scanMock
      .mockRejectedValueOnce(new Error(`loader-boom ${cwd}/data/extensions token=${secret}`))
      .mockResolvedValueOnce(emptyLoadedExtensions());
    const { logger, lines } = recordingLogger();
    const settings = makeConfig(root);
    const secrets = makeSecrets({ extensions: { demo: { token: secret } } });
    const http = await startHttpServer({ settings, secrets, logger }, createServer);

    try {
      const first = await postInitialize(http.url, INITIALIZE_BODY);
      expect(first.status).toBe(500);
      expect(first.text).not.toContain(secret);
      expect(first.text).not.toContain(cwd);

      const logs = lines.join("\n");
      expect(logs).not.toContain(secret);
      expect(logs).not.toContain(cwd);

      const second = await postInitialize(http.url, INITIALIZE_BODY);
      expect(second.status).toBe(200);
      expect(second.text).toContain("agent-search-gateway");
      expect(loaderCalls).toHaveLength(2);
      expect(scanMock).toHaveBeenCalledTimes(2);
    } finally {
      await http.close();
    }
  });
});
