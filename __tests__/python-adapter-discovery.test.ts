import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AdapterReceipt } from "../src/extensions/adapter-install.js";
import { adapterCapabilityKey } from "../src/extensions/adapter-availability.js";
import { AdapterError, type CatalogEntry } from "../src/extensions/repository/index.js";
import { discoverRepository } from "../src/extensions/repository/discovery.js";
import type { AdapterState } from "../src/extensions/runtime.js";
import { createPythonHost } from "../src/python/host.js";
import { runPython } from "../src/python/runner.js";
import type { EmbeddingProvider } from "../src/search/embedding/provider.js";

const SHA = "a".repeat(64);
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0).reverse()) rmSync(root, { recursive: true, force: true });
});

function makeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "asg-adapter-discovery-"));
  roots.push(root);
  return root;
}

function notesEntry(overrides: Partial<CatalogEntry> = {}): CatalogEntry {
  return {
    adapterId: "example-notes",
    platforms: ["notes"],
    domain: "productivity",
    repo: "vendor/notes-mcp",
    url: "https://github.com/vendor/notes-mcp",
    objects: ["note"],
    status: "passed",
    version: "1.2.0",
    name: "示例笔记",
    description: "读取示例笔记对象与搜索能力。",
    aliases: ["notes"],
    gatewayMin: "0.7.0",
    packageSha256: SHA,
    requires: { commands: ["npx"], credentials: ["NOTES_API_KEY"] },
    capabilities: [
      {
        tool: "object",
        sourceId: "example-notes",
        capability: {
          type: "note",
          searchable: false,
          description: "一条笔记",
          aliases: ["\u001b[32m手札\u001b[0m", "Memo\tEntry"],
          refSyntax: "example-notes@note=<id>",
          examples: ["example-notes@note=42"],
        },
      },
      {
        tool: "search",
        sourceId: "gateway.search:example-notes",
        capability: {
          category: "general",
          requiresQuery: true,
          description: "笔记搜索",
          aliases: ["notes", "搜笔记"],
          examples: ["周报"],
        },
      },
      {
        tool: "fetch",
        sourceId: "example-notes",
        capability: {
          name: "note",
          description: "抓取笔记页面",
          aliases: ["notes"],
          examples: ["https://example.org/note/1"],
        },
      },
    ],
    ...overrides,
  };
}

function bulkEntry(index: number): CatalogEntry {
  const suffix = String(index + 1).padStart(2, "0");
  const adapterId = `bulk-adapter-${suffix}`;
  const capabilities: CatalogEntry["capabilities"] = [
    {
      tool: "search",
      sourceId: `gateway.search:bulk_e2e_${suffix}`,
      capability: {
        category: `general_${suffix}`,
        requiresQuery: true,
        description: `shared-repo 搜索能力 ${suffix}`,
        aliases: ["shared-repo"],
        examples: [`shared-repo ${suffix}`],
      },
    },
    {
      tool: "fetch",
      sourceId: adapterId,
      capability: {
        name: `page_${suffix}`,
        description: `shared-repo 抓取能力 ${suffix}`,
      },
    },
    {
      tool: "object",
      sourceId: adapterId,
      capability: {
        type: `note_${suffix}`,
        searchable: true,
        description: `shared-repo 对象能力 ${suffix}`,
        refSyntax: `${adapterId}@item=<id>`,
        examples: [`${adapterId}@item=1`],
      },
    },
  ];
  return notesEntry({
    adapterId,
    platforms: ["bulk"],
    domain: "bulk-repo",
    name: `批量适配器 ${suffix}`,
    description: `shared-repo 适配器 ${suffix}`,
    aliases: ["shared-repo", `bulk_alias_${suffix}`],
    objects: [`note_${suffix}`],
    packageSha256: `${String(index + 1).padStart(2, "0")}${"a".repeat(62)}`,
    capabilities,
  });
}

function bulkEntries(): CatalogEntry[] {
  return Array.from({ length: 18 }, (_, index) => bulkEntry(index));
}

function repositoryKeyOf(item: Awaited<ReturnType<typeof discoverRepository>>["results"][number]): string {
  const capability = item.capability;
  const key = "category" in capability
    ? capability.category
    : "name" in capability
      ? capability.name
      : capability.type;
  return `${item.repository}|${item.adapterId}|${item.tool}|${item.sourceId}|${key}`;
}

function writeLocalRepository(dir: string, entries: CatalogEntry[]): void {
  mkdirSync(join(dir, "catalog"), { recursive: true });
  writeFileSync(
    join(dir, "repository.json"),
    JSON.stringify({ schema_version: 1, name: "Team Repo", catalog: "catalog/index.json" }),
  );
  writeFileSync(join(dir, "catalog", "index.json"), JSON.stringify(entries));
}

function writeInvalidRepository(dir: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "repository.json"),
    JSON.stringify({ schema_version: 2, name: "Broken", catalog: "catalog/index.json" }),
  );
}

function writeConfig(root: string, repositories: Array<{ name: string; path?: string; enabled: boolean }>): void {
  const lines = ["version: 1", "repositories:"];
  lines.push("  official:");
  lines.push("    type: github");
  lines.push("    repo: djasdh/asg-adapters");
  lines.push("    ref: main");
  lines.push("    enabled: false");
  for (const repository of repositories) {
    lines.push(`  ${repository.name}:`);
    lines.push("    type: local");
    lines.push(`    path: ./${repository.path ?? repository.name}`);
    lines.push(`    enabled: ${repository.enabled}`);
  }
  writeFileSync(join(root, "repositories.yaml"), `${lines.join("\n")}\n`);
}

function receiptOf(root: string, originPath: string): AdapterReceipt {
  return {
    schemaVersion: 1,
    id: "example-notes",
    repository: "team",
    version: "1.2.0",
    origin: { type: "local", path: originPath },
    revision: SHA,
    packageSha256: SHA,
    installedAt: "2026-12-21T00:00:00Z",
  };
}

function writeReceipt(root: string, receipt: AdapterReceipt): void {
  const dir = join(root, "data", "extensions", receipt.id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, ".installation.json"), JSON.stringify(receipt));
}

function loadedNotes(receipt: AdapterReceipt, available: AdapterState["available"]): AdapterState {
  const availableCapabilities = new Set<string>();
  if (available !== "none") availableCapabilities.add(adapterCapabilityKey("object", receipt.id, "note"));
  if (available === "full") {
    availableCapabilities.add(adapterCapabilityKey("search", `gateway.search:${receipt.id}`, "general"));
    availableCapabilities.add(adapterCapabilityKey("fetch", receipt.id, "note"));
  }
  return { receipt, available, availableCapabilities };
}

function writeValidTeam(root: string): string {
  const team = join(root, "team");
  writeLocalRepository(team, [notesEntry()]);
  writeConfig(root, [{ name: "team", enabled: true }]);
  return team;
}

describe("discoverRepository", () => {
  it("返回索引静态字段（含去重）与本地收据/宿主状态字段", async () => {
    const root = makeRoot();
    const team = writeValidTeam(root);
    const receipt = receiptOf(root, resolve(root, "team"));
    writeReceipt(root, receipt);
    const loaded = new Map<string, AdapterState>([
      ["example-notes", loadedNotes(receipt, "partial")],
    ]);

    const found = await discoverRepository(
      root,
      { repository: "team", query: "note", match: "exact", tool: "object" },
      loaded,
    );

    expect(found.total).toBe(1);
    expect(found.results).toHaveLength(1);
    const item = found.results[0]!;
    expect(item).toMatchObject({
      tool: "object",
      sourceId: "example-notes",
      displayName: "示例笔记",
      description: "读取示例笔记对象与搜索能力。",
      available: true,
      repository: "team",
      adapterId: "example-notes",
      version: "1.2.0",
      packageSha256: SHA,
      verification: "passed",
      requires: { commands: ["npx"], credentials: ["NOTES_API_KEY"] },
      installed: true,
      loaded: true,
      capability: {
        type: "note",
        searchable: false,
        description: "一条笔记",
        refSyntax: "example-notes@note=<id>",
        examples: ["example-notes@note=42"],
      },
    });
    expect(Object.keys(item)).not.toContain("capabilityKey");
    const fetch = await discoverRepository(root, { repository: "team", tool: "fetch" }, loaded);
    expect(fetch.results[0]).toMatchObject({ installed: true, loaded: true, available: false });
    expect(team).toBe(resolve(root, "team"));

    const offline = await discoverRepository(
      root,
      { repository: "team", query: "note", match: "exact", tool: "object" },
    );
    expect(offline.results[0]).toMatchObject({ installed: true, loaded: false, available: false });

    const unavailable = await discoverRepository(
      root,
      { repository: "team", query: "note", match: "exact", tool: "object" },
      new Map([["example-notes", loadedNotes(receipt, "none")]]),
    );
    expect(unavailable.results[0]).toMatchObject({
      installed: true,
      loaded: true,
      available: false,
    });
  });

  it("未安装时记录 available 为 false，别名与能力字段可参与检索", async () => {
    const root = makeRoot();
    writeValidTeam(root);

    const byAlias = await discoverRepository(root, {
      repository: "team",
      query: "notes",
      match: "exact",
      tool: "fetch",
    });
    expect(byAlias.total).toBe(1);
    expect(byAlias.results[0]).toMatchObject({
      tool: "fetch",
      sourceId: "example-notes",
      installed: false,
      loaded: false,
      available: false,
    });

    const all = await discoverRepository(root, { repository: "team" });
    expect(all.total).toBe(3);
    expect(all.results.every((item) => item.available === false)).toBe(true);
  });

  it("按清洗后的业务别名只命中对应对象或搜索能力", async () => {
    const root = makeRoot();
    writeValidTeam(root);
    const object = await discoverRepository(root, { repository: "team", query: "memo entry", match: "exact" });
    expect(object.total).toBe(1);
    expect(object.results[0]).toMatchObject({
      tool: "object",
      capability: { type: "note", searchable: false, aliases: ["手札", "Memo Entry"] },
    });
    const search = await discoverRepository(root, { repository: "team", query: "搜笔记", match: "exact" });
    expect(search.total).toBe(1);
    expect(search.results[0]).toMatchObject({
      tool: "search",
      capability: { category: "general", aliases: ["notes", "搜笔记"] },
    });
  });

  it("仓库发现复用词法与语义检索，向量输入限于过滤后的公开检索元数据", async () => {
    const root = makeRoot();
    writeValidTeam(root);
    const lexical = await discoverRepository(root, { repository: "team", query: "周报笔记" });
    expect(lexical.results.map((row) => row.tool)).toEqual(["search"]);
    const params = { repository: "team", tool: "object", query: "往事回忆" } as const;
    expect((await discoverRepository(root, params)).total).toBe(0);
    const documents: string[] = [];
    const provider: EmbeddingProvider = {
      name: "fixture", model: "fixture", dim: vi.fn(), probe: vi.fn(),
      async embed(texts, kind) {
        if (kind === "passage") documents.push(...texts);
        return { ok: true, vectors: texts.map(() => new Float32Array([1, 0])), dim: 2 };
      },
    };
    const result = await discoverRepository(root, params, undefined, undefined, undefined, provider);
    expect(result.results).toMatchObject([{ tool: "object", repository: "team", available: false }]);
    const grouped = await discoverRepository(root, { ...params, group_by: "adapter" }, undefined, undefined, undefined, provider);
    expect(grouped.results).toHaveLength(1);
    expect(grouped.results[0].capabilities).toHaveLength(3);
    expect(documents).toHaveLength(1);
    expect(documents[0]).toContain("一条笔记");
    expect(documents[0]).not.toMatch(/NOTES_API_KEY|npx|周报|抓取笔记页面/);
  });

  it("多仓独立失败时告警并返回其余候选，全部失败才抛首个错误码", async () => {
    const root = makeRoot();
    writeValidTeam(root);
    writeInvalidRepository(join(root, "broken"));
    writeConfig(root, [
      { name: "team", enabled: true },
      { name: "broken", enabled: true },
    ]);
    const warnings: string[] = [];

    const found = await discoverRepository(
      root,
      { repository: true, query: "example-notes", match: "exact" },
      undefined,
      undefined,
      (message) => warnings.push(message),
    );
    expect(found.total).toBe(3);
    expect(found.results.every((item) => item.repository === "team")).toBe(true);
    expect(warnings.some((line) => line.includes("broken") && line.includes("REPOSITORY_INVALID"))).toBe(true);

    writeConfig(root, [{ name: "broken", enabled: true }]);
    const allWarnings: string[] = [];
    await expect(
      discoverRepository(
        root,
        { repository: true },
        undefined,
        undefined,
        (message) => allWarnings.push(message),
      ),
    ).rejects.toMatchObject({ code: "REPOSITORY_INVALID" });
    expect(allWarnings.some((line) => line.includes("broken"))).toBe(true);
    await expect(discoverRepository(root, { repository: "broken" })).rejects.toBeInstanceOf(AdapterError);
  });

  it("拒绝禁用或未知仓库、非法 repositories.yaml，并传播取消与损坏收据", async () => {
    const root = makeRoot();
    writeValidTeam(root);

    await expect(discoverRepository(root, { repository: "official" })).rejects.toMatchObject({
      code: "REPOSITORY_NOT_FOUND",
    });
    await expect(discoverRepository(root, { repository: "missing" })).rejects.toMatchObject({
      code: "REPOSITORY_NOT_FOUND",
    });

    const controller = new AbortController();
    controller.abort();
    await expect(
      discoverRepository(root, { repository: "team" }, undefined, controller.signal),
    ).rejects.toMatchObject({ name: "AbortError" });

    writeFileSync(join(root, "repositories.yaml"), "version: 2\nrepositories: {}\n");
    await expect(discoverRepository(root, { repository: true })).rejects.toMatchObject({
      code: "REPOSITORY_INVALID",
    });
  });

  it("损坏收据单独告警并按未安装展示，无安装目录时不重复读盘", async () => {
    const root = makeRoot();
    writeValidTeam(root);
    const receiptDir = join(root, "data", "extensions", "example-notes");
    mkdirSync(receiptDir, { recursive: true });
    writeFileSync(join(receiptDir, ".installation.json"), "{broken");
    const warnings: string[] = [];

    const found = await discoverRepository(
      root,
      { repository: "team" },
      undefined,
      undefined,
      (message) => warnings.push(message),
    );
    expect(found.results).toHaveLength(3);
    expect(found.results.every((item) => item.installed === false)).toBe(true);
    expect(found.results.every((item) => item.available === false)).toBe(true);
    expect(
      warnings.some((line) =>
        line.includes("example-notes") && line.includes("ADAPTER_INTEGRITY_FAILED"),
      ),
    ).toBe(true);

    const cleanRoot = makeRoot();
    writeLocalRepository(join(cleanRoot, "team"), [notesEntry()]);
    writeConfig(cleanRoot, [{ name: "team", enabled: true }]);
    const noInstallWarnings: string[] = [];
    const untouched = await discoverRepository(
      cleanRoot,
      { repository: "team" },
      undefined,
      undefined,
      (message) => noInstallWarnings.push(message),
    );
    expect(untouched.results).toHaveLength(3);
    expect(noInstallWarnings).toEqual([]);
  });

  it("匹配覆盖 platforms 与 domain，loaded 判断要求同源", async () => {
    const root = makeRoot();
    const team = join(root, "team");
    writeLocalRepository(team, [notesEntry({ platforms: ["macos"], domain: "knowledge-base" })]);
    writeConfig(root, [{ name: "team", enabled: true }]);
    const receipt = receiptOf(root, resolve(root, "team"));
    writeReceipt(root, receipt);
    const foreign: AdapterReceipt = {
      ...receipt,
      origin: { type: "local", path: resolve(root, "other-repo") },
    };

    const byPlatform = await discoverRepository(
      root,
      { repository: "team", query: "macos", match: "exact", tool: "search" },
      new Map([["example-notes", loadedNotes(foreign, "full")]]),
    );
    expect(byPlatform.total).toBe(1);
    expect(byPlatform.results[0]).toMatchObject({
      installed: true,
      loaded: false,
      available: false,
    });

    const byDomain = await discoverRepository(
      root,
      { repository: "team", query: "knowledge-base", match: "exact", tool: "search" },
      new Map([["example-notes", loadedNotes(receipt, "full")]]),
    );
    expect(byDomain.total).toBe(1);
    expect(byDomain.results[0]).toMatchObject({
      installed: true,
      loaded: true,
      available: true,
    });
  });

  it("裁剪并清理远端展示元数据，不破坏路由标识", async () => {
    const root = makeRoot();
    const team = join(root, "team");
    const long = "甲".repeat(620);
    writeLocalRepository(team, [
      notesEntry({
        name: `\u001b[31m可见\n名称${long}`,
        description: `  \u001b[2J描述\t内容 ${"乙".repeat(620)} `,
        aliases: Array.from({ length: 12 }, (_, index) => `别名${index}`),
        capabilities: [
          {
            tool: "search",
            sourceId: "gateway.search:sanitize",
            capability: {
              category: "general",
              requiresQuery: true,
              description: `搜\n索\u0007说明${"丙".repeat(620)}`,
              aliases: Array.from({ length: 12 }, (_, index) => `能力别名${index}`),
              examples: ["示例\u001b[31m一", "示例二"],
            },
          },
        ],
      }),
    ]);
    writeConfig(root, [{ name: "team", enabled: true }]);

    const found = await discoverRepository(root, { repository: "team", tool: "search" });
    expect(found.total).toBe(1);
    const item = found.results[0]!;
    expect(item.sourceId).toBe("gateway.search:sanitize");
    expect(item.capability).toMatchObject({ category: "general", requiresQuery: true });
    expect(item.displayName).not.toMatch(/[\u0000-\u001f\u007f\u001b]/);
    expect(item.displayName.length).toBeLessThanOrEqual(500);
    expect(item.displayName).toContain("可见 名称");
    expect(item.description).not.toMatch(/[\u0000-\u001f\u007f\u001b]/);
    expect(item.description!.length).toBeLessThanOrEqual(500);
    if (item.tool !== "search") throw new Error("应返回 search 能力");
    expect(item.capability.description).not.toMatch(/[\u0000-\u001f\u007f\u001b]/);
    expect(item.capability.description!.length).toBeLessThanOrEqual(500);
    expect(item.capability.aliases?.length).toBeLessThanOrEqual(10);
    expect(item.capability.aliases?.[0]).toBe("能力别名0");
    expect(item.capability.examples).toEqual(["示例一", "示例二"]);
  });

  it("冷启动仓库发现告警输出到 stderr 而不写入 Python 通道", async () => {
    const root = makeRoot();
    writeValidTeam(root);
    writeInvalidRepository(join(root, "broken"));
    writeConfig(root, [
      { name: "team", enabled: true },
      { name: "broken", enabled: true },
    ]);
    const chunks: string[] = [];
    const write = vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
      chunks.push(String(chunk));
      return true;
    });
    const host = createPythonHost({ root, cwd: root });
    try {
      const records = await host.call(
        "discover",
        { repository: true, query: "example-notes", match: "exact", tool: "search" },
        new AbortController().signal,
      );
      expect(records).toMatchObject({ page: 1, total: 1, total_pages: 1 });
      expect((records as { results: unknown[] }).results).toHaveLength(1);
      const warning = chunks.join("");
      expect(warning).toContain("broken");
      expect(warning).toContain("REPOSITORY_INVALID");
    } finally {
      write.mockRestore();
      await host.close();
    }
  });

  it("冷启动仅仓库发现不初始化宿主也不执行旧插件入口", async () => {
    const root = makeRoot();
    writeValidTeam(root);
    writeFileSync(
      join(root, "gateway.yaml"),
      [
        "gateway:",
        "  host: 127.0.0.1",
        "  port: 3399",
        "logging:",
        "  level: error",
        '  file: ""',
        "flaresolverr:",
        "  enabled: false",
        "search:",
        "  max_results: 5",
        "  sources: {}",
        "  reverse_image:",
        "    enabled: false",
        "    sources: []",
        "rerank:",
        "  enabled: false",
        "ad_filter:",
        "  enabled: false",
        "  level: off",
        "browser:",
        "  enabled: false",
        "embedding:",
        "  enabled: false",
        "fetch:",
        "  files_route: false",
        `  download_dir: ${JSON.stringify(join(root, "downloads"))}`,
        "",
      ].join("\n"),
    );
    const marker = join(root, "side-effect.marker");
    const pluginDir = join(root, "data", "extensions", "side-effect-plugin");
    mkdirSync(pluginDir, { recursive: true });
    writeFileSync(
      join(pluginDir, "asg-extension.json"),
      JSON.stringify({
        id: "side-effect-plugin",
        name: "Side Effect",
        version: "1.0.0",
        api_version: 2,
        description: "顶层副作用旧插件",
        provides: ["search"],
        entry: "index.mjs",
        search_engines: [{ id: "gateway.search:sideeffect", name: "Side Effect" }],
        config_schema: {
          type: "object",
          properties: { enabled: { type: "boolean", default: true } },
        },
      }),
    );
    writeFileSync(
      join(pluginDir, "index.mjs"),
      [
        'import { writeFileSync } from "node:fs";',
        `writeFileSync(${JSON.stringify(marker)}, "executed", "utf8");`,
        "export const engine = {",
        "  id: 'gateway.search:sideeffect',",
        "  group: 'gateway.search',",
        "  name: 'sideeffect',",
        "  kind: 'gateway',",
        "  displayName: 'Side Effect',",
        "  description: '顶层副作用测试源',",
        "  capabilities: () => [{ category: 'general', requiresQuery: true }],",
        "  available: () => true,",
        "  enabled: () => true,",
        "  runtime: { kind: 'search', search: async () => ({ ok: true, latencyMs: 1, results: [] }) },",
        "};",
      ].join("\n"),
    );

    const host = createPythonHost({ root, cwd: root });
    try {
      const signal = new AbortController().signal;
      const records = await host.call(
        "discover",
        { repository: "team", query: "example-notes", match: "exact", tool: "search" },
        signal,
      );
      expect(records).toMatchObject({ page: 1, total: 1, total_pages: 1 });
      expect((records as { results: unknown[] }).results).toHaveLength(1);
      expect(existsSync(marker)).toBe(false);

      await expect(
        host.call("discover", { repository: "missing" }, signal),
      ).rejects.toMatchObject({ code: "REPOSITORY_NOT_FOUND" });
      expect(existsSync(marker)).toBe(false);

      await host.call("discover", { query: "" }, signal);
      expect(existsSync(marker)).toBe(true);
      const reused = await host.call(
        "discover",
        { repository: "team", query: "example-notes", match: "exact", tool: "search" },
        signal,
      );
      expect(reused).toMatchObject({ page: 1, total: 1, total_pages: 1 });
      expect((reused as { results: unknown[] }).results).toHaveLength(1);
    } finally {
      await host.close();
    }
  });

  it("固定 54 项多能力仓库分页无遗漏无重复，支持筛选、空目录与越界提示", async () => {
    const root = makeRoot();
    const team = join(root, "team");
    writeLocalRepository(team, bulkEntries());
    writeLocalRepository(join(root, "empty"), []);
    writeConfig(root, [
      { name: "team", enabled: true },
      { name: "empty", enabled: true },
    ]);

    const first = await discoverRepository(root, { repository: "team", limit: 50 });
    expect(first).toMatchObject({ page: 1, page_size: 50, total: 54, total_pages: 2 });
    expect(first.results).toHaveLength(50);
    const second = await discoverRepository(root, { repository: "team", limit: 50, page: 2 });
    expect(second).toMatchObject({ page: 2, page_size: 50, total: 54, total_pages: 2 });
    expect(second.results).toHaveLength(4);
    const all = [...first.results, ...second.results];
    expect(all).toHaveLength(54);
    expect(new Set(all.map(repositoryKeyOf)).size).toBe(54);

    const searchRows = (await discoverRepository(root, {
      repository: "team",
      tool: "search",
      limit: 10,
    })).results;
    expect(searchRows).toHaveLength(10);
    const searchAll = [];
    for (let page = 1; page <= 2; page += 1) {
      const chunk = await discoverRepository(root, {
        repository: "team",
        tool: "search",
        limit: 10,
        page,
      });
      expect(chunk).toMatchObject({ page, total: 18, total_pages: 2 });
      searchAll.push(...chunk.results);
    }
    expect(searchAll).toHaveLength(18);
    expect(new Set(searchAll.map(repositoryKeyOf)).size).toBe(18);

    const matched = await discoverRepository(root, {
      repository: "team",
      query: "bulk-adapter-07",
      match: "exact",
      limit: 50,
    });
    expect(matched).toMatchObject({ total: 3, total_pages: 1 });
    expect(matched.results.every((item) => item.adapterId === "bulk-adapter-07")).toBe(true);
    const filteredFirst = await discoverRepository(root, {
      repository: "team",
      query: "bulk-adapter-07",
      match: "exact",
      limit: 2,
    });
    const filteredSecond = await discoverRepository(root, {
      repository: "team",
      query: "bulk-adapter-07",
      match: "exact",
      limit: 2,
      page: 2,
    });
    expect([...filteredFirst.results, ...filteredSecond.results]).toEqual(matched.results);

    const empty = await discoverRepository(root, { repository: "empty" });
    expect(empty).toEqual({
      page: 1,
      page_size: 10,
      total: 0,
      total_pages: 1,
      results: [],
    });
    await expect(
      discoverRepository(root, { repository: "empty", page: 2 }),
    ).rejects.toMatchObject({
      name: "CapabilityPageError",
      code: "CAPABILITY_PAGE_OUT_OF_RANGE",
      page: 2,
      totalPages: 1,
      total: 0,
    });
    await expect(
      discoverRepository(root, { repository: "team", limit: 10, page: 7 }),
    ).rejects.toThrow(/页码 7 超出.*6 页.*54 条/);
  });

  it("Python 冷启动仓库 discover 自动跨页不重查首页、break 不预读且保留过滤参数", async () => {
    const root = makeRoot();
    writeLocalRepository(join(root, "team"), bulkEntries());
    writeConfig(root, [{ name: "team", enabled: true }]);
    // 冷启动只读仓库发现不应读取 gateway.yaml；若误装配宿主会在此配置解析失败。
    writeFileSync(join(root, "gateway.yaml"), "gateway: [broken\n", "utf8");
    const seen: Array<{ method: string; params: Record<string, unknown> }> = [];
    const host = createPythonHost({ root, cwd: root });
    const call = async (method: string, params: Record<string, unknown>, signal: AbortSignal) => {
      seen.push({ method, params });
      return host.call(method, params, signal);
    };
    const run = (code: string) => runPython({
      executable: process.env.PYTHON ?? "python3",
      cwd: root,
      code,
      timeoutMs: 10_000,
      call,
    });
    try {
      seen.length = 0;
      const auto = await run([
        "import json",
        "from asg import discover",
        "rows = discover(repository='team', limit=50)",
        "assert rows['page'] == 1 and rows['page_size'] == 50, rows",
        "assert rows['total'] == 54 and rows['total_pages'] == 2, rows",
        "assert len(rows) == 50 and bool(rows) is True, rows",
        "assert rows[0] == rows['results'][0] and rows[1:3] == rows['results'][1:3], rows",
        "encoded = json.loads(json.dumps(rows))",
        "assert encoded['total'] == 54 and len(encoded['results']) == 50, encoded",
        "items = [row for row in rows]",
        "keys = {(row['repository'], row['adapterId'], row['tool'], row['sourceId'],",
        "         row['capability'].get('category', row['capability'].get('name', row['capability'].get('type')))) for row in items}",
        "assert len(items) == 54 and len(keys) == 54, (len(items), len(keys))",
        "print('auto-ok')",
      ].join("\n"));
      expect(auto).toEqual({ exitCode: 0, stdout: "auto-ok\n", stderr: "" });
      expect(seen).toEqual([
        { method: "discover", params: { query: "", limit: 50, repository: "team" } },
        { method: "discover", params: { query: "", limit: 50, repository: "team", page: 2 } },
      ]);

      seen.length = 0;
      const lazy = await run([
        "from asg import discover",
        "first = next(iter(discover(repository='team', limit=50)))",
        "assert first['adapterId'] == 'bulk-adapter-01', first",
        "explicit = list(discover(repository='team', limit=50, page=2))",
        "assert len(explicit) == 4, len(explicit)",
        "print('lazy-ok')",
      ].join("\n"));
      expect(lazy).toEqual({ exitCode: 0, stdout: "lazy-ok\n", stderr: "" });
      expect(seen).toEqual([
        { method: "discover", params: { query: "", limit: 50, repository: "team" } },
        { method: "discover", params: { query: "", limit: 50, repository: "team", page: 2 } },
      ]);

      seen.length = 0;
      const filtered = await run([
        "from asg import discover",
        "items = list(discover('shared-repo', tool='search', match='regex', repository='team', limit=9))",
        "keys = {(row['repository'], row['adapterId'], row['tool'], row['sourceId'], row['capability']['category']) for row in items}",
        "assert len(items) == 18 and len(keys) == 18, len(items)",
        "print('filtered-ok')",
      ].join("\n"));
      expect(filtered).toEqual({ exitCode: 0, stdout: "filtered-ok\n", stderr: "" });
      expect(seen).toEqual([
        {
          method: "discover",
          params: {
            query: "shared-repo",
            tool: "search",
            match: "regex",
            limit: 9,
            repository: "team",
          },
        },
        {
          method: "discover",
          params: {
            query: "shared-repo",
            tool: "search",
            match: "regex",
            limit: 9,
            repository: "team",
            page: 2,
          },
        },
      ]);

      seen.length = 0;
      const errors = await run([
        "from asg import discover",
        "try:",
        "    discover(repository='team', limit=10, page=7)",
        "except RuntimeError as exc:",
        "    assert exc.code == 'CAPABILITY_PAGE_OUT_OF_RANGE', getattr(exc, 'code', None)",
        "    assert '页码 7 超出' in str(exc), str(exc)",
        "else:",
        "    raise AssertionError('越界页未报错')",
        "try:",
        "    discover(repository='team', limit=51)",
        "except RuntimeError as exc:",
        "    assert exc.code == 'PYTHON_BRIDGE_INVALID_PARAMS', getattr(exc, 'code', None)",
        "else:",
        "    raise AssertionError('非法 limit 未拒绝')",
        "try:",
        "    discover(repository='team', page=0)",
        "except RuntimeError as exc:",
        "    assert exc.code == 'PYTHON_BRIDGE_INVALID_PARAMS', getattr(exc, 'code', None)",
        "else:",
        "    raise AssertionError('非法 page 未拒绝')",
        "print('errors-ok')",
      ].join("\n"));
      expect(errors).toEqual({ exitCode: 0, stdout: "errors-ok\n", stderr: "" });
    } finally {
      await host.close();
    }
  });
});
