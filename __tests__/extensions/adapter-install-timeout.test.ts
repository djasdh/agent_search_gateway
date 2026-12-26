import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ensurePersisted } from "../../src/extensions/adapter-install.js";
import { HTTPS_REQUEST_TIMEOUT_MS } from "../../src/extensions/repository/index.js";
import { AdapterError } from "../../src/extensions/repository/index.js";
import { buildAdapterRepository } from "../helpers/adapter-e2e.js";

const tempDirs: string[] = [];

function tempRoot(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "asg-adapter-timeout-"));
  tempDirs.push(dir);
  return dir;
}

function writeRepositoriesYaml(root: string, base: string): void {
  fs.writeFileSync(
    path.join(root, "repositories.yaml"),
    [
      "version: 1",
      "repositories:",
      "  site:",
      "    type: https",
      `    url: ${JSON.stringify(base)}`,
      "    enabled: true",
      "",
    ].join("\n"),
    "utf8",
  );
}

function errorOf(promise: Promise<unknown>): Promise<AdapterError> {
  return promise.then(
    () => {
      throw new Error("预期安装失败但实际成功");
    },
    (error: unknown) => {
      if (error instanceof AdapterError) return error;
      throw error;
    },
  );
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("适配器 HTTPS 安装超时诊断", () => {
  it("多段累计超时报告单资源期限与累计耗时、阶段文件并可重试且不落半成品", async () => {
    const root = tempRoot();
    const repoDir = tempRoot();
    const base = "https://example.test/static";
    const packages = buildAdapterRepository(repoDir, {
      alpha: "http://127.0.0.1:1/alpha",
      beta: "http://127.0.0.1:1/beta",
    });
    const adapterId = packages.alpha.id;
    writeRepositoriesYaml(root, base);

    const routes = new Map<string, () => Response | Promise<Response>>();
    const readRepoFile = (relative: string) => {
      const file = path.join(repoDir, relative);
      return new Response(fs.readFileSync(file), { status: 200 });
    };
    routes.set(`${base}/repository.json`, () => readRepoFile("repository.json"));
    routes.set(`${base}/catalog/index.json`, () => readRepoFile("catalog/index.json"));
    for (const file of ["adapter.json", "asg-extension.json", "index.mjs", "gateway.yaml"]) {
      routes.set(
        `${base}/adapters/${adapterId}/${file}`,
        () => readRepoFile(path.join("adapters", adapterId, file)),
      );
    }
    vi.stubGlobal("fetch", async (input: string | URL | Request) => {
      const url = typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
      const route = routes.get(url);
      if (!route) return new Response("not found", { status: 404 });
      return route();
    });

    const repository = {
      name: "site",
      origin: { type: "https" as const, url: base },
      enabled: true,
    };
    // 先写入一份有效缓存，模拟刷新失败后回退缓存，再读到慢包文件形成两段各 30 秒。
    const { readRepository } = await import("../../src/extensions/repository/index.js");
    await readRepository(root, repository);

    let markRefresh!: () => void;
    const refreshStarted = new Promise<void>((resolve) => {
      markRefresh = resolve;
    });
    let markPackage!: () => void;
    const packageStarted = new Promise<void>((resolve) => {
      markPackage = resolve;
    });
    routes.set(`${base}/repository.json`, () => {
      markRefresh();
      return new Promise<Response>(() => {});
    });
    routes.set(`${base}/adapters/${adapterId}/index.mjs`, () => {
      markPackage();
      return new Promise<Response>(() => {});
    });

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
    const pending = ensurePersisted(root, {
      repository: "site",
      adapterId,
      packageSha256: packages.alpha.packageSha256,
    });
    const failure = errorOf(pending);
    await refreshStarted;
    await vi.advanceTimersByTimeAsync(HTTPS_REQUEST_TIMEOUT_MS);
    await packageStarted;
    await vi.advanceTimersByTimeAsync(HTTPS_REQUEST_TIMEOUT_MS);
    const error = await failure;
    vi.useRealTimers();

    expect(error.code).toBe("REPOSITORY_UNAVAILABLE");
    expect(error.message).toContain("index.mjs");
    expect(error.message).toContain("30 秒");
    expect(error.message).toContain("60 秒");
    expect(error.message).toContain("可重试");
    expect(error.message).toContain("site");
    expect(error.message).toContain(adapterId);
    expect(error.message).not.toContain("总期限");
    expect(error).toMatchObject({
      retryable: true,
      repository: "site",
      adapterId,
      stage: "读取包文件",
      file: "index.mjs",
      completedFiles: 2,
      timeoutMs: HTTPS_REQUEST_TIMEOUT_MS,
      attempts: 1,
    });
    expect(error.elapsedMs).toBeGreaterThanOrEqual(60_000);
    expect(error.elapsedMs).toBeLessThan(61_000);

    const extensions = path.join(root, "data", "extensions");
    expect(fs.existsSync(extensions) ? fs.readdirSync(extensions) : []).toEqual([]);
  });
});
