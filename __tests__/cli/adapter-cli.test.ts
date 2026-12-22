import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Reporter } from "../../src/cli/output.js";
import type { ExtensionManifest, InstalledExtensionInfo } from "../../src/extensions/index.js";
import {
  run,
  setExtensionsApiForTests,
} from "../../src/cli/commands/extensions.js";

const mocks = vi.hoisted(() => ({
  listRepositories: vi.fn(),
  getRepository: vi.fn(),
  readRepository: vi.fn(),
  addRepository: vi.fn(),
  removeRepository: vi.fn(),
  setRepositoryEnabled: vi.fn(),
  discoverRepository: vi.fn(),
  ensurePersisted: vi.fn(),
}));

vi.mock("../../src/extensions/repository/index.js", () => ({
  listRepositories: mocks.listRepositories,
  getRepository: mocks.getRepository,
  readRepository: mocks.readRepository,
  addRepository: mocks.addRepository,
  removeRepository: mocks.removeRepository,
  setRepositoryEnabled: mocks.setRepositoryEnabled,
}));

vi.mock("../../src/extensions/repository/discovery.js", () => ({
  discoverRepository: mocks.discoverRepository,
}));

vi.mock("../../src/extensions/adapter-install.js", () => ({
  ensurePersisted: mocks.ensurePersisted,
}));

type ReporterStub = Reporter & { info: ReturnType<typeof vi.fn> };

function fakeReporter(): ReporterStub {
  return {
    mode: "jsonl",
    event: vi.fn(),
    info: vi.fn(),
    line: vi.fn(),
    result: vi.fn(),
  } as unknown as ReporterStub;
}

function adapterError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}

const TEAM_REPOSITORY = {
  name: "team",
  origin: { type: "github", repo: "owner/repo" },
  enabled: true,
  ref: "main",
};

function snapshotOf(repository: unknown, revision?: string) {
  return {
    repository,
    entries: [{ adapterId: "demo" }, { adapterId: "other" }],
    ...(revision === undefined ? {} : { revision }),
  };
}

const MANIFEST: ExtensionManifest = {
  id: "demo-adapter",
  name: "Demo Adapter",
  version: "1.2.3",
  api_version: 2,
  provides: ["fetch"],
  entry: "index.mjs",
};

function persisted(changed = true, repository = "team") {
  return {
    receipt: {
      schemaVersion: 1,
      id: "demo-adapter",
      version: "1.2.3",
      repository,
      origin: { type: "github", repo: "owner/repo" },
      revision: "a".repeat(40),
      packageSha256: "b".repeat(64),
      installedAt: "2026-12-21T00:00:00Z",
    },
    dir: "/root/data/extensions/demo-adapter",
    manifest: MANIFEST,
    requires: { commands: ["npx"], credentials: ["API_KEY"] },
    changed,
  };
}

const REPOSITORY_SEARCH_RESULT = {
  total: 1,
  results: [
    {
      tool: "search",
      sourceId: "gateway.search:demo",
      displayName: "Demo Adapter",
      available: true,
      capability: { category: "general", requiresQuery: true },
      repository: "team",
      adapterId: "demo-adapter",
      version: "1.0.0",
      packageSha256: "b".repeat(64),
      verification: "passed",
      requires: { commands: [], credentials: [] },
      installed: true,
      loaded: false,
    },
  ],
};

beforeEach(() => {
  for (const mock of Object.values(mocks)) mock.mockReset();
});

afterEach(() => {
  setExtensionsApiForTests(null);
});

describe("asg extensions repo", () => {
  it("list 输出仓库表格与 JSON 数据", async () => {
    const local = {
      name: "local",
      origin: { type: "local", path: "/srv/adapters" },
      enabled: false,
    };
    mocks.listRepositories.mockResolvedValue([TEAM_REPOSITORY, local]);

    const result = await run({
      root: "/root",
      reporter: fakeReporter(),
      rest: ["repo", "list"],
    });

    expect(mocks.listRepositories).toHaveBeenCalledWith("/root");
    expect(result.human).toContain("NAME");
    expect(result.human).toContain("team");
    expect(result.human).toContain("owner/repo");
    expect(result.human).toContain("main");
    expect(result.human).toContain("local");
    expect(result.human).toContain("no");
    expect(result.data).toEqual({ repositories: [TEAM_REPOSITORY, local] });
  });

  it("add 传递 name/source/--ref，并报告来源与引用", async () => {
    mocks.addRepository.mockResolvedValue(TEAM_REPOSITORY);

    const result = await run({
      root: "/root",
      reporter: fakeReporter(),
      rest: ["repo", "add", "team", "owner/repo", "--ref", "main"],
    });

    expect(mocks.addRepository).toHaveBeenCalledWith(
      "/root",
      "team",
      "owner/repo",
      "main",
    );
    expect(result.data).toEqual({ repository: TEAM_REPOSITORY });
    expect(result.human).toContain("team");
    expect(result.human).toContain("owner/repo");
    expect(result.human).toContain("@ main");
  });

  it("add 支持 https 与本地目录来源，并把错误码映射成 CLI 错误", async () => {
    const https = {
      name: "static",
      origin: { type: "https", url: "https://example.test/adapters" },
      enabled: true,
    };
    mocks.addRepository.mockResolvedValueOnce(https);
    const added = await run({
      root: "/root",
      reporter: fakeReporter(),
      rest: ["repo", "add", "static", "https://example.test/adapters"],
    });
    expect(mocks.addRepository).toHaveBeenLastCalledWith(
      "/root",
      "static",
      "https://example.test/adapters",
      undefined,
    );
    expect(added.human).toContain("https");

    mocks.addRepository.mockRejectedValueOnce(
      adapterError("REPOSITORY_INVALID", "仓库名不合法"),
    );
    await expect(
      run({
        root: "/root",
        reporter: fakeReporter(),
        rest: ["repo", "add", "Bad", "/tmp/adapters"],
      }),
    ).rejects.toMatchObject({ code: "REPOSITORY_INVALID", exitCode: 4 });
  });

  it("remove / enable / disable 调用对应持久化 API", async () => {
    mocks.removeRepository.mockResolvedValue(undefined);
    mocks.setRepositoryEnabled.mockResolvedValue(undefined);

    const removed = await run({
      root: "/root",
      reporter: fakeReporter(),
      rest: ["repo", "remove", "team"],
    });
    expect(mocks.removeRepository).toHaveBeenCalledWith("/root", "team");
    expect(removed.data).toEqual({ name: "team", removed: true });
    expect(removed.human).toContain("已删除仓库");

    const enabled = await run({
      root: "/root",
      reporter: fakeReporter(),
      rest: ["repo", "enable", "team"],
    });
    expect(mocks.setRepositoryEnabled).toHaveBeenLastCalledWith("/root", "team", true);
    expect(enabled.data).toEqual({ name: "team", enabled: true });

    const disabled = await run({
      root: "/root",
      reporter: fakeReporter(),
      rest: ["repo", "disable", "team"],
    });
    expect(mocks.setRepositoryEnabled).toHaveBeenLastCalledWith("/root", "team", false);
    expect(disabled.data).toEqual({ name: "team", enabled: false });
  });

  it("update <name> 刷新单个仓库并转发告警，未标记 fallback 时不按告警文案误判", async () => {
    mocks.getRepository.mockResolvedValue(TEAM_REPOSITORY);
    mocks.readRepository.mockImplementation(
      async (_root: string, _repository: unknown, options: { warn?: (m: string) => void }) => {
        options.warn?.("刷新失败，使用上一份有效缓存：仅文案相似但没有 fallback 字段");
        return snapshotOf(TEAM_REPOSITORY, "abc123");
      },
    );
    const reporter = fakeReporter();

    const result = await run({
      root: "/root",
      reporter,
      rest: ["repo", "update", "team"],
    });

    expect(mocks.getRepository).toHaveBeenCalledWith("/root", "team");
    const [root, repository, options] = mocks.readRepository.mock.calls[0]!;
    expect(root).toBe("/root");
    expect(repository).toEqual(TEAM_REPOSITORY);
    expect(options).toMatchObject({ refresh: true, warn: expect.any(Function) });
    expect(reporter.info).toHaveBeenCalledWith(
      "警告: 刷新失败，使用上一份有效缓存：仅文案相似但没有 fallback 字段",
    );
    expect(result.data).toMatchObject({
      name: "team",
      revision: "abc123",
      entries: 2,
      status: "updated",
      fallback: false,
    });
    expect(result.human).toContain("已更新仓库 team");
    expect(result.human).toContain("修订 abc123");
  });

  it("update 不带名字时只刷新已启用仓库，支持全局 --json 且不输出完整 snapshot", async () => {
    const local = {
      name: "local",
      origin: { type: "local", path: "/srv/adapters" },
      enabled: true,
    };
    const disabled = {
      name: "disabled",
      origin: { type: "local", path: "/srv/disabled" },
      enabled: false,
    };
    mocks.listRepositories.mockResolvedValue([TEAM_REPOSITORY, disabled, local]);
    mocks.readRepository.mockImplementation(async (_root: string, repository: unknown) =>
      snapshotOf(repository),
    );

    const result = await run({
      root: "/root",
      reporter: fakeReporter(),
      rest: ["repo", "update", "--json"],
    });

    expect(mocks.readRepository).toHaveBeenCalledTimes(2);
    expect(
      mocks.readRepository.mock.calls.some(
        ([, repository]) => (repository as { name?: string }).name === "disabled",
      ),
    ).toBe(false);
    expect(result.data).toMatchObject({
      repositories: [
        { name: "team", entries: 2, status: "updated", fallback: false },
        { name: "local", entries: 2, status: "updated", fallback: false },
      ],
    });
    const reports = (result.data as { repositories: Array<Record<string, unknown>> }).repositories;
    expect(reports).toHaveLength(2);
    expect(reports[0]).not.toHaveProperty("snapshot");
    expect(reports[0]).not.toHaveProperty("repository");
    expect(JSON.stringify(result.data)).not.toContain('"snapshot"');
    expect(result.human).toContain("已更新仓库 team");
    expect(result.human).toContain("已更新仓库 local");
    expect(result.human).not.toContain("disabled");
  });

  it("update 全部时单个源失败不阻断其他源，并报告成功/失败", async () => {
    const bad = {
      name: "bad",
      origin: { type: "https", url: "https://example.test/bad" },
      enabled: true,
    };
    const local = {
      name: "local",
      origin: { type: "local", path: "/srv/adapters" },
      enabled: true,
    };
    mocks.listRepositories.mockResolvedValue([TEAM_REPOSITORY, bad, local]);
    mocks.readRepository.mockImplementation(async (_root: string, repository: unknown) => {
      const name = (repository as { name: string }).name;
      if (name === "bad") {
        throw adapterError("REPOSITORY_UNAVAILABLE", "上游不可达");
      }
      return snapshotOf(repository, `${name}-rev`);
    });

    const result = await run({
      root: "/root",
      reporter: fakeReporter(),
      rest: ["repo", "update"],
    });

    expect(mocks.readRepository).toHaveBeenCalledTimes(3);
    expect(result.data).toMatchObject({
      repositories: [
        {
          name: "team",
          status: "updated",
          revision: "team-rev",
          entries: 2,
          fallback: false,
        },
        {
          name: "bad",
          status: "failed",
          error: { code: "REPOSITORY_UNAVAILABLE", message: "上游不可达" },
        },
        {
          name: "local",
          status: "updated",
          revision: "local-rev",
          entries: 2,
          fallback: false,
        },
      ],
    });
    expect(result.human).toContain("已更新仓库 team");
    expect(result.human).toContain("更新仓库 bad 失败（REPOSITORY_UNAVAILABLE）：上游不可达");
    expect(result.human).toContain("已更新仓库 local");
  });

  it("update 全部失败时才抛错，并取首个失败码", async () => {
    const first = {
      name: "first",
      origin: { type: "local", path: "/srv/first" },
      enabled: true,
    };
    const second = {
      name: "second",
      origin: { type: "local", path: "/srv/second" },
      enabled: true,
    };
    mocks.listRepositories.mockResolvedValue([first, second]);
    mocks.readRepository
      .mockRejectedValueOnce(adapterError("REPOSITORY_UNAVAILABLE", "第一个失败"))
      .mockRejectedValueOnce(adapterError("REPOSITORY_INVALID", "第二个失败"));

    await expect(
      run({ root: "/root", reporter: fakeReporter(), rest: ["repo", "update"] }),
    ).rejects.toMatchObject({ code: "REPOSITORY_UNAVAILABLE", exitCode: 1 });
    expect(mocks.readRepository).toHaveBeenCalledTimes(2);
  });

  it("显式刷新失败回退旧缓存时按 snapshot.fallback 报告回退而不是已更新", async () => {
    mocks.getRepository.mockResolvedValue(TEAM_REPOSITORY);
    mocks.readRepository.mockImplementation(
      async (_root: string, _repository: unknown, options: { warn?: (m: string) => void }) => {
        options.warn?.("来源刷新异常：已改用旧版索引");
        return { ...snapshotOf(TEAM_REPOSITORY, "old-rev"), fallback: true };
      },
    );
    const reporter = fakeReporter();

    const result = await run({
      root: "/root",
      reporter,
      rest: ["repo", "update", "team"],
    });

    expect(result.data).toMatchObject({
      name: "team",
      status: "fallback",
      fallback: true,
      revision: "old-rev",
      entries: 2,
    });
    expect(result.data).not.toHaveProperty("snapshot");
    expect(result.human).not.toContain("已更新仓库");
    expect(result.human).toContain("刷新仓库 team 失败，已回退旧缓存");
    expect(result.human).toContain("旧缓存");
    expect(reporter.info).toHaveBeenCalledWith(
      "警告: 来源刷新异常：已改用旧版索引",
    );
  });

  it("用法错误与 AdapterError 映射", async () => {
    for (const args of [
      ["repo"],
      ["repo", "nope"],
      ["repo", "toString"],
      ["repo", "constructor"],
      ["repo", "__proto__"],
      ["repo", "hasOwnProperty"],
      ["repo", "list", "extra"],
      ["repo", "add", "team"],
      ["repo", "add", "team", "owner/repo", "--nope"],
      ["repo", "remove"],
      ["repo", "enable"],
      ["repo", "disable", "team", "extra"],
      ["repo", "update", "a", "b"],
    ]) {
      await expect(
        run({ root: "/root", reporter: fakeReporter(), rest: args }),
      ).rejects.toMatchObject({ code: "UNEXPECTED", exitCode: 2 });
    }

    mocks.listRepositories.mockRejectedValue(
      adapterError("REPOSITORY_UNAVAILABLE", "无法访问仓库"),
    );
    await expect(
      run({ root: "/root", reporter: fakeReporter(), rest: ["repo", "list"] }),
    ).rejects.toMatchObject({ code: "REPOSITORY_UNAVAILABLE", exitCode: 1 });

    const help = await run({
      root: "/root",
      reporter: fakeReporter(),
      rest: ["repo", "--help"],
    });
    expect(help.human).toContain("asg extensions repo");
  });
});

describe("asg extensions install 仓库适配器", () => {
  it("持久化安装并报告版本、状态与复用提示", async () => {
    mocks.ensurePersisted.mockResolvedValue(persisted(true));

    const result = await run({
      root: "/root",
      reporter: fakeReporter(),
      rest: ["install", "team:demo-adapter"],
    });

    expect(mocks.ensurePersisted).toHaveBeenCalledWith(
      "/root",
      "team:demo-adapter",
      undefined,
      undefined,
      expect.any(Function),
    );
    expect(result.data).toMatchObject({
      id: "demo-adapter",
      repository: "team",
      version: "1.2.3",
      packageSha256: "b".repeat(64),
      installed: true,
      loaded: false,
      availability: "none",
      changed: true,
      requires: { commands: ["npx"], credentials: ["API_KEY"] },
      restarted: false,
    });
    expect(result.data).toMatchObject({
      receipt: {
        schemaVersion: 1,
        id: "demo-adapter",
        repository: "team",
        version: "1.2.3",
        origin: { type: "github", repo: "owner/repo" },
      },
    });
    expect(result.human).toContain("已安装适配器 Demo Adapter (demo-adapter) v1.2.3");
    expect(result.human).toContain("install(\"team:demo-adapter\")");
    expect(result.human).toContain("复用");
    expect(result.human).toContain("/root/data/extensions/demo-adapter");
  });

  it("幂等复用 changed=false，并接受省略仓库名的 adapterId", async () => {
    mocks.ensurePersisted.mockResolvedValue(persisted(false, "official"));

    const result = await run({
      root: "/root",
      reporter: fakeReporter(),
      rest: ["install", "demo-adapter"],
    });

    expect(mocks.ensurePersisted).toHaveBeenCalledWith(
      "/root",
      "demo-adapter",
      undefined,
      undefined,
      expect.any(Function),
    );
    expect(result.data).toMatchObject({ changed: false, repository: "official" });
    expect(result.human).toContain("已复用适配器");
    expect(result.human).toContain("未重复写入");
  });

  it("裸合法 ID owner 进入默认 official 适配器安装而非旧 GitHub 路径", async () => {
    const legacyInstall = vi.fn();
    setExtensionsApiForTests({ install: legacyInstall as never });
    const base = persisted(false, "official");
    mocks.ensurePersisted.mockResolvedValue({
      ...base,
      dir: "/root/data/extensions/owner",
      manifest: { ...MANIFEST, id: "owner", name: "Owner Adapter" },
      receipt: { ...base.receipt, id: "owner", repository: "official" },
    });

    const result = await run({
      root: "/root",
      reporter: fakeReporter(),
      rest: ["install", "owner"],
    });

    expect(mocks.ensurePersisted).toHaveBeenCalledWith(
      "/root",
      "owner",
      undefined,
      undefined,
      expect.any(Function),
    );
    expect(legacyInstall).not.toHaveBeenCalled();
    expect(result.data).toMatchObject({
      id: "owner",
      repository: "official",
      changed: false,
    });
    expect(result.human).toContain('install("official:owner")');
  });

  it("拒绝非法目标与不适用的 --backend", async () => {
    for (const args of [
      ["install", "official:web"],
      ["install", "official:file"],
      ["install", "BAD:demo-adapter"],
      ["install", ":demo-adapter"],
      ["install", "official:"],
      ["install", "a:b:c"],
      ["install", "official:demo-adapter@1.0.0"],
      ["install", "official:demo-adapter", "--backend", "demo-api"],
    ]) {
      await expect(
        run({ root: "/root", reporter: fakeReporter(), rest: args }),
      ).rejects.toMatchObject({ code: "UNEXPECTED", exitCode: 2 });
    }
    expect(mocks.ensurePersisted).not.toHaveBeenCalled();
  });

  it("保留旧版 owner/repo 安装路径，不受适配器路径影响", async () => {
    const install = vi.fn(async (): Promise<InstalledExtensionInfo> => ({
      id: "legacy-plugin",
      version: "1.0.0",
      name: "Legacy Plugin",
      provides: ["fetch"],
      backends: [],
      fetch_channels: [],
      search_engines: [],
      path: "/root/data/extensions/legacy-plugin",
    }));
    setExtensionsApiForTests({ install });

    const result = await run({
      root: "/root",
      reporter: fakeReporter(),
      rest: ["install", "owner/repo@v1.0.0"],
    });

    expect(install).toHaveBeenCalledWith({
      root: "/root",
      repo: "owner/repo",
      version: "1.0.0",
      logger: expect.any(Function),
    });
    expect(mocks.ensurePersisted).not.toHaveBeenCalled();
    expect(result.data).toMatchObject({ id: "legacy-plugin", restarted: false });
    expect(result.human).toContain("重启网关后生效");
  });

  it("AdapterError 保留错误码并映射退出码", async () => {
    mocks.ensurePersisted.mockRejectedValue(
      adapterError("ADAPTER_NOT_FOUND", "未找到适配器"),
    );
    await expect(
      run({
        root: "/root",
        reporter: fakeReporter(),
        rest: ["install", "official:missing"],
      }),
    ).rejects.toMatchObject({ code: "ADAPTER_NOT_FOUND", exitCode: 3 });

    mocks.ensurePersisted.mockRejectedValue(
      adapterError("ADAPTER_CONFLICT", "来源冲突"),
    );
    await expect(
      run({
        root: "/root",
        reporter: fakeReporter(),
        rest: ["install", "official:demo"],
      }),
    ).rejects.toMatchObject({ code: "ADAPTER_CONFLICT", exitCode: 4 });
  });
});

describe("asg extensions search --repo", () => {
  it("走仓库发现并输出仓库记录字段", async () => {
    mocks.discoverRepository.mockResolvedValue(REPOSITORY_SEARCH_RESULT);
    const reporter = fakeReporter();

    const result = await run({
      root: "/root",
      reporter,
      rest: ["search", "foo", "bar", "--repo", "team", "--limit", "5"],
    });

    expect(mocks.discoverRepository).toHaveBeenCalledWith(
      "/root",
      { repository: "team", query: "foo bar", limit: 5 },
      undefined,
      undefined,
      expect.any(Function),
    );
    const warn = mocks.discoverRepository.mock.calls[0]![4] as (message: string) => void;
    warn("读取失败");
    expect(reporter.info).toHaveBeenCalledWith("警告: 读取失败");
    expect(result.data).toMatchObject({
      repository: "team",
      query: "foo bar",
      total: 1,
    });
    expect(result.human).toContain("team:demo-adapter v1.0.0");
    expect(result.human).toContain("可用");
  });

  it("默认仍走原 GitHub 搜索，不调用仓库发现", async () => {
    const search = vi.fn(async () => []);
    setExtensionsApiForTests({ search });

    const result = await run({
      root: "/root",
      reporter: fakeReporter(),
      rest: ["search", "foo", "--limit", "5"],
    });

    expect(search).toHaveBeenCalledWith({ query: "foo", limit: 5 });
    expect(mocks.discoverRepository).not.toHaveBeenCalled();
    expect(result.data).toEqual({ query: "foo", results: [] });
  });

  it("校验 --repo 相关参数并映射仓库错误", async () => {
    for (const args of [
      ["search", "foo", "--repo"],
      ["search", "foo", "--repo="],
      ["search", "foo", "--repo", "--limit", "5"],
      ["search", "--repo", "--limit", "5"],
      ["search", "foo", "--repo", "team", "--limit", "51"],
      ["search", "foo", "--repo", "team", "--nope"],
    ]) {
      await expect(
        run({ root: "/root", reporter: fakeReporter(), rest: args }),
      ).rejects.toMatchObject({ code: "UNEXPECTED", exitCode: 2 });
    }

    mocks.discoverRepository.mockRejectedValue(
      adapterError("REPOSITORY_NOT_FOUND", "仓库未配置"),
    );
    await expect(
      run({
        root: "/root",
        reporter: fakeReporter(),
        rest: ["search", "foo", "--repo", "missing"],
      }),
    ).rejects.toMatchObject({ code: "REPOSITORY_NOT_FOUND", exitCode: 3 });
  });
});
