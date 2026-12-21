import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Reporter } from "../../src/cli/output.js";
import { run } from "../../src/cli/commands/extensions.js";
import {
  buildAdapterRepository,
  writeRepositoriesConfig,
} from "../helpers/adapter-e2e.js";

const tempDirs: string[] = [];

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "asg-adapter-cli-errors-"));
  tempDirs.push(dir);
  return dir;
}

function fakeReporter() {
  return {
    mode: "jsonl",
    event: vi.fn(),
    info: vi.fn(),
    line: vi.fn(),
    result: vi.fn(),
  } as unknown as Reporter & { info: ReturnType<typeof vi.fn> };
}

function trapFetch(): ReturnType<typeof vi.fn> {
  const fetch = vi.fn(async () => {
    throw new Error("不应触网");
  });
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

function buildWorkspace() {
  const parent = tempDir();
  const root = path.join(parent, "root");
  const repoDir = path.join(parent, "repo");
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(repoDir, { recursive: true });
  const packages = buildAdapterRepository(repoDir, {
    alpha: "http://127.0.0.1:1/alpha",
    beta: "http://127.0.0.1:1/beta",
  });
  writeRepositoriesConfig(root, repoDir, parent);
  return { root, packages };
}

afterEach(() => {
  vi.unstubAllGlobals();
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("真实 CLI 仓库错误路径（不触网）", () => {
  it("--repo 缺少 value 时按用法错误拒绝，不调用仓库读取或网络", async () => {
    const fetch = trapFetch();
    const root = tempDir();
    for (const args of [
      ["search", "foo", "--repo"],
      ["search", "foo", "--repo="],
      ["search", "foo", "--repo", "--limit", "5"],
      ["search", "--repo", "--limit", "5"],
    ]) {
      await expect(
        run({ root, reporter: fakeReporter(), rest: args }),
      ).rejects.toMatchObject({ code: "UNEXPECTED", exitCode: 2 });
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it("未配置/禁用仓库返回 REPOSITORY_NOT_FOUND 且不触网", async () => {
    const fetch = trapFetch();
    const { root } = buildWorkspace();

    await expect(
      run({
        root,
        reporter: fakeReporter(),
        rest: ["search", "alpha", "--repo", "unknown"],
      }),
    ).rejects.toMatchObject({ code: "REPOSITORY_NOT_FOUND", exitCode: 3 });

    await expect(
      run({
        root,
        reporter: fakeReporter(),
        rest: ["search", "alpha", "--repo", "disabled"],
      }),
    ).rejects.toMatchObject({ code: "REPOSITORY_NOT_FOUND", exitCode: 3 });

    await expect(
      run({
        root,
        reporter: fakeReporter(),
        rest: ["search", "alpha", "--repo", "missing"],
      }),
    ).rejects.toMatchObject({ code: "REPOSITORY_UNAVAILABLE", exitCode: 1 });

    await expect(
      run({
        root,
        reporter: fakeReporter(),
        rest: ["repo", "add", "bad/name", "/tmp/does-not-exist"],
      }),
    ).rejects.toMatchObject({ code: "REPOSITORY_INVALID", exitCode: 4 });

    expect(fetch).not.toHaveBeenCalled();
  });

  it("仓库声明损坏报 REPOSITORY_INVALID 且不触网", async () => {
    const fetch = trapFetch();
    const root = tempDir();
    fs.writeFileSync(
      path.join(root, "repositories.yaml"),
      "version: 2\nrepositories: {}\n",
      "utf8",
    );

    await expect(
      run({ root, reporter: fakeReporter(), rest: ["repo", "list"] }),
    ).rejects.toMatchObject({ code: "REPOSITORY_INVALID", exitCode: 4 });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("本地仓库 repo list / search --repo / install 全链路不触网", async () => {
    const fetch = trapFetch();
    const { root, packages } = buildWorkspace();

    const listed = await run({
      root,
      reporter: fakeReporter(),
      rest: ["repo", "list"],
    });
    expect(listed.data).toMatchObject({
      repositories: expect.arrayContaining([
        expect.objectContaining({ name: "local", enabled: true }),
        expect.objectContaining({ name: "disabled", enabled: false }),
      ]),
    });

    const found = await run({
      root,
      reporter: fakeReporter(),
      rest: ["search", "alpha-e2e", "--repo", "local"],
    });
    expect(found.data).toMatchObject({
      repository: "local",
      query: "alpha-e2e",
    });
    expect(found.data).toMatchObject({
      results: expect.arrayContaining([
        expect.objectContaining({
          repository: "local",
          adapterId: "alpha-e2e",
          version: packages.alpha.version,
        }),
      ]),
    });
    expect(found.human).toContain("local:alpha-e2e");

    const installed = await run({
      root,
      reporter: fakeReporter(),
      rest: ["install", "local:alpha-e2e"],
    });
    expect(installed.data).toMatchObject({
      id: "alpha-e2e",
      repository: "local",
      version: packages.alpha.version,
      packageSha256: packages.alpha.packageSha256,
      installed: true,
      loaded: false,
      changed: true,
    });
    expect(installed.human).toContain('install("local:alpha-e2e")');

    const reused = await run({
      root,
      reporter: fakeReporter(),
      rest: ["install", "local:alpha-e2e"],
    });
    expect(reused.data).toMatchObject({
      id: "alpha-e2e",
      version: packages.alpha.version,
      changed: false,
    });
    expect(fetch).not.toHaveBeenCalled();
  });
});
