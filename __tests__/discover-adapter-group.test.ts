import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cwd } from "node:process";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AdapterDiscoveryResult } from "../src/extensions/repository/discovery.js";
import { discoverRepository } from "../src/extensions/repository/discovery.js";
import type { CatalogEntry } from "../src/extensions/repository/index.js";
import type { FetchResolveOutcome, FetchService } from "../src/fetch/service.js";
import { createPythonBridge } from "../src/python/bridge.js";
import { createPythonHost } from "../src/python/host.js";
import { runPython } from "../src/python/runner.js";
import type { SearchService } from "../src/search/service-types.js";

const PYTHON = process.env.PYTHON ?? "python3";
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0).reverse()) rmSync(root, { recursive: true, force: true });
});

function makeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "asg-adapter-group-"));
  roots.push(root);
  return root;
}

function writeLocalRepository(dir: string, entries: CatalogEntry[]): void {
  mkdirSync(join(dir, "catalog"), { recursive: true });
  writeFileSync(
    join(dir, "repository.json"),
    JSON.stringify({ schema_version: 1, name: "Group Repo", catalog: "catalog/index.json" }),
  );
  writeFileSync(join(dir, "catalog", "index.json"), JSON.stringify(entries));
}

function writeConfig(root: string, names: readonly string[]): void {
  const lines = ["version: 1", "repositories:"];
  lines.push("  official:");
  lines.push("    type: github");
  lines.push("    repo: djasdh/asg-adapters");
  lines.push("    ref: main");
  lines.push("    enabled: false");
  for (const name of names) {
    lines.push(`  ${name}:`);
    lines.push("    type: local");
    lines.push(`    path: ./${name}`);
    lines.push("    enabled: true");
  }
  writeFileSync(join(root, "repositories.yaml"), `${lines.join("\n")}\n`);
}

function fiveCapabilityEntry(overrides: Partial<CatalogEntry> = {}): CatalogEntry {
  return {
    adapterId: "gpw-adapter",
    platforms: ["linux"],
    domain: "finance",
    objects: ["company", "earnings", "price", "stock"],
    status: "passed",
    version: "0.1.0",
    name: "GPW 五能力适配器",
    description: "GPW group-filter 五能力适配器",
    aliases: ["gpw"],
    gatewayMin: "0.7.0",
    packageSha256: "1".repeat(64),
    requires: { commands: ["python3"], credentials: ["GPW_TOKEN"] },
    capabilities: [
      {
        tool: "search",
        sourceId: "gateway.search:gpw",
        capability: {
          category: "general",
          requiresQuery: true,
          description: "GPW 搜索 unique-five-match",
          aliases: ["gpw-search"],
          examples: ["GPW 行情"],
        },
      },
      {
        tool: "object",
        sourceId: "gpw-adapter",
        capability: {
          type: "company",
          searchable: true,
          description: "GPW 公司资料",
          refSyntax: "gpw-adapter@company=<id>",
          examples: ["gpw-adapter@company=1"],
        },
      },
      {
        tool: "object",
        sourceId: "gpw-adapter",
        capability: {
          type: "earnings",
          searchable: true,
          description: "GPW 财报",
          refSyntax: "gpw-adapter@earnings=<id>",
        },
      },
      {
        tool: "object",
        sourceId: "gpw-adapter",
        capability: {
          type: "price",
          searchable: true,
          description: "GPW 行情价格",
          refSyntax: "gpw-adapter@price=<id>",
        },
      },
      {
        tool: "object",
        sourceId: "gpw-adapter",
        capability: {
          type: "stock",
          searchable: true,
          description: "GPW 股票列表",
          refSyntax: "gpw-adapter@stock=<id>",
        },
      },
    ],
    ...overrides,
  };
}

function twoCapabilityEntry(index: number): CatalogEntry {
  const suffix = String(index).padStart(2, "0");
  return {
    adapterId: `adapter-${suffix}`,
    platforms: ["linux"],
    domain: "bulk",
    objects: [],
    status: "untested",
    version: "1.0.0",
    name: `适配器 ${suffix}`,
    description: `group-filter 适配器 ${suffix}`,
    aliases: [`alias_${suffix}`],
    gatewayMin: "0.7.0",
    packageSha256: `${suffix}${"b".repeat(62)}`,
    requires: { commands: [], credentials: [] },
    capabilities: [
      {
        tool: "search",
        sourceId: `gateway.search:group_${suffix}`,
        capability: {
          category: `cat_${suffix}`,
          requiresQuery: true,
          description: `适配器 ${suffix} 搜索能力`,
        },
      },
      {
        tool: "fetch",
        sourceId: `adapter-${suffix}`,
        capability: {
          name: `page_${suffix}`,
          description: `适配器 ${suffix} 抓取能力`,
        },
      },
    ],
  };
}

function pagedEntries(): CatalogEntry[] {
  return [
    fiveCapabilityEntry(),
    ...Array.from({ length: 11 }, (_, index) => twoCapabilityEntry(index + 1)),
  ];
}

function capabilityLabels(record: AdapterDiscoveryResult["results"][number]): string[] {
  return record.capabilities.map((item) => {
    const capability = item.capability;
    const key = "category" in capability
      ? capability.category
      : "name" in capability
        ? capability.name
        : capability.type;
    return `${item.tool}|${item.sourceId}|${key}`;
  });
}

describe("仓库 discover 按适配器聚合", () => {
  it("五项能力仅占一条，匹配一项仍保留全部能力与仓库字段", async () => {
    const root = makeRoot();
    writeLocalRepository(join(root, "team"), [fiveCapabilityEntry(), twoCapabilityEntry(1)]);
    writeConfig(root, ["team"]);

    const grouped = await discoverRepository(root, {
      repository: "team",
      query: "unique-five-match",
      match: "regex",
      group_by: "adapter",
      limit: 50,
    });
    expect(grouped).toEqual({
      page: 1,
      page_size: 50,
      total: 1,
      total_pages: 1,
      results: [expect.any(Object)],
    });
    const record = grouped.results[0]!;
    expect(record).toMatchObject({
      repository: "team",
      adapterId: "gpw-adapter",
      displayName: "GPW 五能力适配器",
      description: "GPW group-filter 五能力适配器",
      version: "0.1.0",
      packageSha256: "1".repeat(64),
      verification: "passed",
      requires: { commands: ["python3"], credentials: ["GPW_TOKEN"] },
      installed: false,
      loaded: false,
      available: false,
    });
    expect(record).not.toHaveProperty("tool");
    expect(record).not.toHaveProperty("sourceId");
    expect(record).not.toHaveProperty("capability");
    expect(record.capabilities).toHaveLength(5);
    expect(capabilityLabels(record)).toEqual([
      "search|gateway.search:gpw|general",
      "object|gpw-adapter|company",
      "object|gpw-adapter|earnings",
      "object|gpw-adapter|price",
      "object|gpw-adapter|stock",
    ]);
    for (const capability of record.capabilities) {
      expect(capability).toMatchObject({
        displayName: "GPW 五能力适配器",
        available: false,
      });
      expect(capability.sourceId).toBeTruthy();
      expect(capability.capability).toBeTruthy();
    }

    const byOtherCapability = await discoverRepository(root, {
      repository: "team",
      query: "price",
      match: "regex",
      group_by: "adapter",
      limit: 50,
    });
    expect(byOtherCapability.total).toBe(1);
    expect(byOtherCapability.results[0]!.capabilities).toHaveLength(5);

    const defaultView = await discoverRepository(root, {
      repository: "team",
      query: "unique-five-match",
      match: "regex",
      limit: 50,
    });
    expect(defaultView.total).toBe(1);
    expect(defaultView.results[0]).toMatchObject({
      tool: "search",
      sourceId: "gateway.search:gpw",
    });
  });

  it("先筛选匹配适配器再按适配器分页，total 与总页数按适配器计数", async () => {
    const root = makeRoot();
    writeLocalRepository(join(root, "paged"), pagedEntries());
    writeLocalRepository(join(root, "empty"), []);
    writeConfig(root, ["paged", "empty"]);

    const first = await discoverRepository(root, {
      repository: "paged",
      group_by: "adapter",
      limit: 5,
    });
    expect(first).toMatchObject({ page: 1, page_size: 5, total: 12, total_pages: 3 });
    expect(first.results).toHaveLength(5);
    const collected: AdapterDiscoveryResult["results"] = [];
    for (let page = 1; page <= 3; page += 1) {
      const chunk = await discoverRepository(root, {
        repository: "paged",
        group_by: "adapter",
        limit: 5,
        page,
      });
      expect(chunk).toMatchObject({ page, page_size: 5, total: 12, total_pages: 3 });
      collected.push(...chunk.results);
    }
    expect(collected).toHaveLength(12);
    expect(new Set(collected.map((item) => item.adapterId)).size).toBe(12);
    expect(collected.reduce((sum, item) => sum + item.capabilities.length, 0)).toBe(27);
    const gpw = collected.find((item) => item.adapterId === "gpw-adapter")!;
    expect(gpw.capabilities).toHaveLength(5);

    const filtered = await discoverRepository(root, {
      repository: "paged",
      group_by: "adapter",
      query: "group-filter",
      match: "regex",
      tool: "search",
      limit: 5,
      page: 2,
    });
    expect(filtered).toMatchObject({ page: 2, page_size: 5, total: 12, total_pages: 3 });
    expect(filtered.results).toHaveLength(5);
    expect(filtered.results.every((item) =>
      item.capabilities.some((capability) => capability.tool === "search"),
    )).toBe(true);
    expect(filtered.results.some((item) =>
      item.capabilities.some((capability) => capability.tool !== "search"),
    )).toBe(true);

    const defaultView = await discoverRepository(root, {
      repository: "paged",
      limit: 50,
    });
    expect(defaultView).toMatchObject({ total: 27, total_pages: 1 });
    expect(defaultView.results).toHaveLength(27);

    const empty = await discoverRepository(root, {
      repository: "empty",
      group_by: "adapter",
    });
    expect(empty).toEqual({
      page: 1,
      page_size: 10,
      total: 0,
      total_pages: 1,
      results: [],
    });
    await expect(
      discoverRepository(root, { repository: "empty", group_by: "adapter", page: 2 }),
    ).rejects.toMatchObject({
      code: "CAPABILITY_PAGE_OUT_OF_RANGE",
      page: 2,
      totalPages: 1,
      total: 0,
    });
    await expect(
      discoverRepository(root, { repository: "paged", group_by: "adapter", limit: 5, page: 4 }),
    ).rejects.toThrow(/页码 4 超出.*3 页.*12 条适配器/);
  });

  it("跨仓库同名适配器按 (repository, adapterId) 分开聚合不混合", async () => {
    const root = makeRoot();
    const baseA = fiveCapabilityEntry();
    writeLocalRepository(join(root, "repo-a"), [
      {
        ...baseA,
        adapterId: "same-adapter",
        packageSha256: "a".repeat(64),
        capabilities: baseA.capabilities.map((capability) =>
          capability.tool === "object"
            ? { ...capability, sourceId: "same-adapter" }
            : capability,
        ),
      },
    ]);
    writeLocalRepository(join(root, "repo-b"), [
      fiveCapabilityEntry({
        adapterId: "same-adapter",
        version: "2.0.0",
        status: "partial",
        packageSha256: "b".repeat(64),
        requires: { commands: [], credentials: [] },
        capabilities: [
          {
            tool: "fetch",
            sourceId: "same-adapter",
            capability: { name: "marker-b", description: "repo-b marker-b 专属抓取" },
          },
        ],
      }),
    ]);
    writeConfig(root, ["repo-a", "repo-b"]);

    const all = await discoverRepository(root, {
      repository: true,
      group_by: "adapter",
      limit: 50,
    });
    expect(all).toMatchObject({ total: 2, total_pages: 1 });
    expect(all.results).toHaveLength(2);
    const repoA = all.results.find((item) => item.repository === "repo-a")!;
    const repoB = all.results.find((item) => item.repository === "repo-b")!;
    expect(repoA.adapterId).toBe("same-adapter");
    expect(repoB.adapterId).toBe("same-adapter");
    expect(repoA.version).toBe("0.1.0");
    expect(repoB.version).toBe("2.0.0");
    expect(repoA.packageSha256).toBe("a".repeat(64));
    expect(repoB.packageSha256).toBe("b".repeat(64));
    expect(repoA.capabilities).toHaveLength(5);
    expect(repoB.capabilities).toHaveLength(1);
    expect(repoB.capabilities[0]).toMatchObject({
      tool: "fetch",
      capability: { name: "marker-b" },
    });

    const onlyB = await discoverRepository(root, {
      repository: true,
      query: "marker-b",
      match: "regex",
      group_by: "adapter",
      limit: 50,
    });
    expect(onlyB.total).toBe(1);
    expect(onlyB.results[0]!.repository).toBe("repo-b");
    expect(onlyB.results[0]!.capabilities).toHaveLength(1);

    const selectedA = await discoverRepository(root, {
      repository: "repo-a",
      group_by: "adapter",
      limit: 50,
    });
    expect(selectedA.total).toBe(1);
    expect(selectedA.results[0]!.repository).toBe("repo-a");
    expect(selectedA.results[0]!.capabilities).toHaveLength(5);
  });

  it("Python 冷启动聚合分页自动迭代保留参数、break 不预读，并透传安装目标字段", async () => {
    const root = makeRoot();
    writeLocalRepository(join(root, "paged"), pagedEntries());
    writeConfig(root, ["paged"]);
    writeFileSync(join(root, "gateway.yaml"), "gateway: [broken\n", "utf8");
    const seen: Array<{ method: string; params: Record<string, unknown> }> = [];
    const host = createPythonHost({ root, cwd: root });
    const runHost = (code: string) => runPython({
      executable: PYTHON,
      cwd: root,
      code,
      timeoutMs: 10_000,
      call: async (method, params, signal) => {
        seen.push({ method, params });
        return host.call(method, params, signal);
      },
    });
    try {
      seen.length = 0;
      const auto = await runHost([
        "import json",
        "from asg import discover",
        "items = list(discover(repository='paged', group_by='adapter', limit=5))",
        "assert len(items) == 12, len(items)",
        "assert len({r['adapterId'] for r in items}) == 12, items",
        "gpw = next(r for r in items if r['adapterId'] == 'gpw-adapter')",
        "assert len(gpw['capabilities']) == 5 and gpw['packageSha256'] == '1' * 64, gpw",
        "rows = discover(repository='paged', group_by='adapter', limit=5)",
        "assert rows['page'] == 1 and rows['total'] == 12 and rows['total_pages'] == 3, rows",
        "assert len(rows) == 5 and rows[0] == rows['results'][0], rows",
        "encoded = json.loads(json.dumps(rows))",
        "assert encoded['results'][0]['adapterId'] and 'capabilities' in encoded['results'][0], encoded",
        "print('group-auto-ok')",
      ].join("\n"));
      expect(auto).toEqual({ exitCode: 0, stdout: "group-auto-ok\n", stderr: "" });
      expect(seen).toEqual([
        {
          method: "discover",
          params: { query: "", repository: "paged", group_by: "adapter", limit: 5 },
        },
        {
          method: "discover",
          params: { query: "", repository: "paged", group_by: "adapter", limit: 5, page: 2 },
        },
        {
          method: "discover",
          params: { query: "", repository: "paged", group_by: "adapter", limit: 5, page: 3 },
        },
        {
          method: "discover",
          params: { query: "", repository: "paged", group_by: "adapter", limit: 5 },
        },
      ]);

      seen.length = 0;
      const lazy = await runHost([
        "from asg import discover",
        "for row in discover(repository='paged', group_by='adapter', limit=5):",
        "    print(row['adapterId'])",
        "    break",
        "explicit = list(discover(repository='paged', group_by='adapter', limit=5, page=2))",
        "assert len(explicit) == 5, len(explicit)",
        "filtered = list(discover(repository='paged', query='group-filter', match='regex',",
        "                         tool='search', group_by='adapter', limit=5))",
        "assert len(filtered) == 12, len(filtered)",
        "print('group-lazy-ok')",
      ].join("\n"));
      expect(lazy).toEqual({ exitCode: 0, stdout: "adapter-01\ngroup-lazy-ok\n", stderr: "" });
      expect(seen).toEqual([
        {
          method: "discover",
          params: { query: "", repository: "paged", group_by: "adapter", limit: 5 },
        },
        {
          method: "discover",
          params: { query: "", repository: "paged", group_by: "adapter", limit: 5, page: 2 },
        },
        {
          method: "discover",
          params: {
            query: "group-filter",
            tool: "search",
            match: "regex",
            limit: 5,
            repository: "paged",
            group_by: "adapter",
          },
        },
        {
          method: "discover",
          params: {
            query: "group-filter",
            tool: "search",
            match: "regex",
            limit: 5,
            repository: "paged",
            group_by: "adapter",
            page: 2,
          },
        },
        {
          method: "discover",
          params: {
            query: "group-filter",
            tool: "search",
            match: "regex",
            limit: 5,
            repository: "paged",
            group_by: "adapter",
            page: 3,
          },
        },
      ]);

      seen.length = 0;
      const errors = await runHost([
        "from asg import discover",
        "try:",
        "    discover(repository='paged', group_by='adapter', limit=5, page=4)",
        "except RuntimeError as exc:",
        "    assert exc.code == 'CAPABILITY_PAGE_OUT_OF_RANGE', getattr(exc, 'code', None)",
        "    assert '页码 4 超出' in str(exc), str(exc)",
        "else:",
        "    raise AssertionError('越界未报错')",
        "for call in (lambda: discover(group_by='adapter'),",
        "             lambda: discover(repository=False, group_by='adapter'),",
        "             lambda: discover(repository='paged', group_by='capability')):",
        "    try:",
        "        call()",
        "    except RuntimeError as exc:",
        "        assert exc.code == 'PYTHON_BRIDGE_INVALID_PARAMS', getattr(exc, 'code', None)",
        "    else:",
        "        raise AssertionError('非法 group_by 未拒绝')",
        "import io, contextlib",
        "buf = io.StringIO()",
        "with contextlib.redirect_stdout(buf):",
        "    help(discover)",
        "help_text = buf.getvalue()",
        "assert 'group_by' in help_text and \"adapter\" in help_text, help_text",
        "assert 'install(record)' in help_text, help_text",
        "print('group-errors-ok')",
      ].join("\n"));
      expect(errors).toEqual({ exitCode: 0, stdout: "group-errors-ok\n", stderr: "" });
    } finally {
      await host.close();
    }

    const grouped = await discoverRepository(root, {
      repository: "paged",
      query: "unique-five-match",
      match: "regex",
      group_by: "adapter",
      limit: 50,
    });
    const discover = vi.fn(async () => grouped);
    const install = vi.fn(async () => ({
      id: "gpw-adapter",
      repository: "paged",
      version: "0.1.0",
      packageSha256: "1".repeat(64),
      installed: true as const,
      loaded: true as const,
      availability: "full" as const,
      changed: true,
    }));
    const bridge = createPythonBridge({
      search: vi.fn<SearchService["search"]>(async () => ({ ok: true, text: "", results: [] })),
      fetch: vi.fn<FetchService["fetch"]>(async () => ({ ok: true, text: "" })),
      resolve: vi.fn<FetchService["resolve"]>(
        async (ref): Promise<FetchResolveOutcome> => ({ ok: true, ref, text: "" }),
      ),
      discover,
      install,
      publish: vi.fn(async () => ({ ref: "file@test" })),
    });
    const installed = await runPython({
      executable: PYTHON,
      cwd: cwd(),
      code: [
        "from asg import discover, install",
        "rows = discover(repository='paged', group_by='adapter', limit=50)",
        "record = next(iter(rows))",
        "assert len(record['capabilities']) == 5, record",
        "ack = install(record)",
        "assert ack['id'] == 'gpw-adapter', ack",
        "print('group-install-ok')",
      ].join("\n"),
      timeoutMs: 10_000,
      call: (method, params, signal) => bridge(method, params, signal),
    });
    expect(installed).toEqual({ exitCode: 0, stdout: "group-install-ok\n", stderr: "" });
    expect(discover).toHaveBeenCalledWith(
      {
        query: "",
        repository: "paged",
        group_by: "adapter",
        limit: 50,
      },
      expect.any(AbortSignal),
    );
    expect(install).toHaveBeenCalledWith(
      {
        repository: "paged",
        adapterId: "gpw-adapter",
        packageSha256: "1".repeat(64),
      },
      expect.any(AbortSignal),
    );
  });
});
