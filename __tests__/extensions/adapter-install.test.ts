import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ensurePersisted,
  readAdapterReceipt,
  readInstalledAdapter,
  sameOrigin,
  type AdapterReceipt,
} from "../../src/extensions/adapter-install.js";
import { installExtension } from "../../src/extensions/index.js";
import { AdapterError } from "../../src/extensions/repository/index.js";
import { normalizeOrigin } from "../../src/extensions/repository/origin.js";

const gatewayVersion = vi.hoisted(() => ({ value: "0.7.0" }));

vi.mock("../../src/version.js", () => ({
  get GATEWAY_VERSION() {
    return gatewayVersion.value;
  },
}));

interface PackageSpec {
  id?: string;
  version?: string;
  catalogVersion?: string;
  gatewayMin?: string;
  schemaVersion?: number;
  kind?: string;
  services?: string[];
  omitServices?: boolean;
  manifest?: Record<string, unknown>;
  catalog?: Record<string, unknown>;
  requires?: { commands: string[]; credentials: string[] };
  gatewayYaml?: string;
  entryText?: string;
}

interface PackageFixture {
  id: string;
  packageSha256: string;
  files: Record<string, string>;
  catalogEntry: Record<string, unknown>;
}

const tempDirs: string[] = [];

function tempRoot(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "asg-adapter-install-"));
  tempDirs.push(dir);
  return dir;
}

function sha256(data: string | Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

function writeText(file: string, content: string | Buffer): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function defaultGatewayYaml(id: string): string {
  return [
    "search:",
    "  sources:",
    "    demo_source:",
    "      type: mcp",
    "      adapter_only: true",
    "      tool: demo_tool",
    "      transport:",
    "        type: stdio",
    "        command: node",
    "        args: [server.mjs]",
    "extensions:",
    `  ${id}:`,
    "    mcp_sources: [demo_source]",
    "",
  ].join("\n");
}

function buildManifest(spec: PackageSpec, id: string, version: string): Record<string, unknown> {
  const base: Record<string, unknown> = {
    id,
    name: "Demo Adapter",
    version,
    api_version: 2,
    provides: ["fetch"],
    entry: "index.mjs",
    ...(spec.omitServices ? {} : { services: spec.services ?? ["mcp"] }),
    objects: [{ type: "note", description: "note", schema: { type: "object" } }],
  };
  return { ...base, ...(spec.manifest ?? {}) };
}

function manifestIncludesMcp(manifest: Record<string, unknown>): boolean {
  return Array.isArray(manifest.services) && manifest.services.includes("mcp");
}

function buildCatalogEntry(
  spec: PackageSpec,
  id: string,
  version: string,
  packageSha256: string,
  requires: { commands: string[]; credentials: string[] },
): Record<string, unknown> {
  const base: Record<string, unknown> = {
    adapterId: id,
    platforms: ["demo"],
    objects: ["note"],
    status: "passed",
    version,
    name: "Demo Adapter",
    gatewayMin: spec.gatewayMin ?? "0.1.0",
    packageSha256,
    requires,
    capabilities: [
      {
        tool: "object",
        sourceId: id,
        capability: { type: "note", searchable: false },
      },
      {
        tool: "search",
        sourceId: `gateway.search:${id}`,
        capability: { category: "general", requiresQuery: true },
      },
      {
        tool: "fetch",
        sourceId: id,
        capability: { name: "note" },
      },
    ],
  };
  return { ...base, ...(spec.catalog ?? {}) };
}

interface ResolvedIdentity {
  id: string;
  version: string;
  gatewayMin: string;
  requires: { commands: string[]; credentials: string[] };
}

function resolveIdentity(spec: PackageSpec): ResolvedIdentity {
  return {
    id: spec.id ?? "demo-adapter",
    version: spec.version ?? "1.0.0",
    gatewayMin: spec.gatewayMin ?? "0.1.0",
    requires: spec.requires ?? { commands: ["npx"], credentials: ["DEMO_KEY"] },
  };
}

function buildAdapterText(spec: PackageSpec, files: Record<string, string>, identity: ResolvedIdentity): string {
  const manifestText = files["asg-extension.json"];
  const entryText = files["index.mjs"];
  if (manifestText === undefined || entryText === undefined) {
    throw new Error("测试包缺少必需安装文件");
  }
  const adapterMeta = {
    schema_version: spec.schemaVersion ?? 1,
    id: identity.id,
    version: identity.version,
    kind: spec.kind ?? "extension",
    gateway_min: identity.gatewayMin,
    requires: identity.requires,
    files: {
      "asg-extension.json": sha256(manifestText),
      "index.mjs": sha256(entryText),
      ...(files["gateway.yaml"] !== undefined
        ? { "gateway.yaml": sha256(files["gateway.yaml"]) }
        : {}),
    },
  };
  return `${JSON.stringify(adapterMeta, null, 2)}\n`;
}

function buildPackage(spec: PackageSpec = {}): PackageFixture {
  const identity = resolveIdentity(spec);
  const manifest = buildManifest(spec, identity.id, identity.version);
  const manifestText = `${JSON.stringify(manifest, null, 2)}\n`;
  const entryText = spec.entryText ?? "export const fetch = {};\n";
  const includeGateway = manifestIncludesMcp(manifest) || spec.gatewayYaml !== undefined;
  const files: Record<string, string> = {
    "asg-extension.json": manifestText,
    "index.mjs": entryText,
  };
  if (includeGateway) {
    files["gateway.yaml"] = spec.gatewayYaml ?? defaultGatewayYaml(identity.id);
  }
  const adapterText = buildAdapterText(spec, files, identity);
  const packageSha256 = sha256(adapterText);
  return {
    id: identity.id,
    packageSha256,
    files: { "adapter.json": adapterText, ...files },
    catalogEntry: buildCatalogEntry(
      spec,
      identity.id,
      spec.catalogVersion ?? identity.version,
      packageSha256,
      identity.requires,
    ),
  };
}

function writeRepositoryDir(dir: string, packages: PackageFixture[]): void {
  writeText(
    path.join(dir, "repository.json"),
    `${JSON.stringify({ schema_version: 1, name: "Test Repo", catalog: "catalog/index.json" })}\n`,
  );
  for (const pkg of packages) {
    for (const [name, content] of Object.entries(pkg.files)) {
      writeText(path.join(dir, "adapters", pkg.id, name), content);
    }
  }
  const entries = packages.map((pkg) => pkg.catalogEntry);
  writeText(path.join(dir, "catalog", "index.json"), `${JSON.stringify(entries, null, 2)}\n`);
}

interface LocalRepoConfig {
  path: string;
  enabled?: boolean;
}

function writeRepositoriesYaml(root: string, repos: Record<string, LocalRepoConfig>): void {
  const lines = ["version: 1", "repositories:"];
  for (const [name, config] of Object.entries(repos)) {
    const enabled = config.enabled ?? true;
    lines.push(
      `  ${name}:`,
      "    type: local",
      `    path: ${JSON.stringify(config.path)}`,
      `    enabled: ${String(enabled)}`,
    );
  }
  writeText(path.join(root, "repositories.yaml"), `${lines.join("\n")}\n`);
}

function createLocalFixture(spec: PackageSpec = {}): {
  root: string;
  repoDir: string;
  pkg: PackageFixture;
} {
  const root = tempRoot();
  const repoDir = path.join(root, "repo");
  const pkg = buildPackage(spec);
  writeRepositoryDir(repoDir, [pkg]);
  writeRepositoriesYaml(root, { local: { path: repoDir } });
  return { root, repoDir, pkg };
}

async function captureError(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
    return undefined;
  } catch (error) {
    return error;
  }
}

async function expectAdapterError(promise: Promise<unknown>, code: string): Promise<void> {
  const error = await captureError(promise);
  expect(error).toBeInstanceOf(AdapterError);
  expect(error).toMatchObject({ code });
}

function extensionDir(root: string, id: string): string {
  return path.join(root, "data", "extensions", id);
}

function extensionEntries(root: string): string[] {
  const dir = path.join(root, "data", "extensions");
  return fs.existsSync(dir) ? fs.readdirSync(dir) : [];
}

function installedNames(root: string, id: string): string[] {
  return fs.readdirSync(extensionDir(root, id)).sort();
}

function copyInstalledTree(fromRoot: string, toRoot: string, id: string): void {
  const source = extensionDir(fromRoot, id);
  const target = extensionDir(toRoot, id);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.cpSync(source, target, { recursive: true });
}

function rewriteCatalog(
  repoDir: string,
  mutate: (entry: Record<string, unknown>) => void,
): void {
  const file = path.join(repoDir, "catalog", "index.json");
  const entries = JSON.parse(fs.readFileSync(file, "utf8")) as Array<Record<string, unknown>>;
  for (const entry of entries) mutate(entry);
  writeText(file, `${JSON.stringify(entries, null, 2)}\n`);
}

function rewriteAdapterMeta(
  repoDir: string,
  id: string,
  mutate: (meta: Record<string, unknown>) => void,
): string {
  const file = path.join(repoDir, "adapters", id, "adapter.json");
  const meta = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
  mutate(meta);
  const text = `${JSON.stringify(meta, null, 2)}\n`;
  writeText(file, text);
  return sha256(text);
}

function rewritePackageAdapterMeta(
  repoDir: string,
  id: string,
  mutate: (meta: Record<string, unknown>) => void,
): void {
  const packageSha256 = rewriteAdapterMeta(repoDir, id, mutate);
  rewriteCatalog(repoDir, (entry) => {
    if (entry.adapterId === id) entry.packageSha256 = packageSha256;
  });
}

afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("sameOrigin", () => {
  it("按归一化来源比较 GitHub、HTTPS 与本地路径", () => {
    const githubA = normalizeOrigin({ type: "github", repo: "Owner/Repo" }, "a");
    const githubB = normalizeOrigin({ type: "github", repo: "owner/repo" }, "b");
    const httpsA = normalizeOrigin({ type: "https", url: "https://EXAMPLE.com/adapters/" }, "a");
    const httpsB = normalizeOrigin({ type: "https", url: "https://example.com/adapters" }, "b");
    const localA = normalizeOrigin({ type: "local", path: "./a/../repo" }, "a");
    const localB = normalizeOrigin({ type: "local", path: "repo" }, "b");
    const githubOther = normalizeOrigin({ type: "github", repo: "owner/other" }, "c");
    expect(sameOrigin(githubA, githubB)).toBe(true);
    expect(sameOrigin(httpsA, httpsB)).toBe(true);
    expect(sameOrigin(localA, localB)).toBe(true);
    expect(sameOrigin(githubA, githubOther)).toBe(false);
  });
});

describe("V1 适配器持久化", () => {
  it("从本地仓库安装、写收据并保持离线幂等复用", async () => {
    const { root, repoDir, pkg } = createLocalFixture();
    const first = await ensurePersisted(root, "local:demo-adapter");

    expect(first.changed).toBe(true);
    expect(first.receipt).toMatchObject({
      schemaVersion: 1,
      id: "demo-adapter",
      version: "1.0.0",
      repository: "local",
      origin: { type: "local", path: repoDir },
      packageSha256: pkg.packageSha256,
    });
    expect(first.receipt.revision).toBe(pkg.packageSha256);
    expect(first.manifest.id).toBe("demo-adapter");
    expect(first.requires).toEqual({ commands: ["npx"], credentials: ["DEMO_KEY"] });
    expect(installedNames(root, "demo-adapter")).toEqual([
      ".installation.json",
      "adapter.json",
      "asg-extension.json",
      "gateway.yaml",
      "index.mjs",
    ]);
    expect(fs.readFileSync(path.join(first.dir, "index.mjs"), "utf8")).toBe(
      pkg.files["index.mjs"],
    );

    const reread = await readInstalledAdapter(root, "demo-adapter");
    expect(reread).toMatchObject({ changed: false, dir: first.dir });
    expect(await readAdapterReceipt(root, "demo-adapter")).toEqual(first.receipt);

    const second = await ensurePersisted(root, "local:demo-adapter");
    expect(second.changed).toBe(false);
    expect(second.receipt).toEqual(first.receipt);

    const offlineRoot = tempRoot();
    copyInstalledTree(root, offlineRoot, "demo-adapter");
    writeRepositoriesYaml(offlineRoot, { local: { path: repoDir } });
    fs.rmSync(repoDir, { recursive: true, force: true });
    const offline = await ensurePersisted(offlineRoot, "local:demo-adapter");
    expect(offline.changed).toBe(false);
    expect(offline.receipt).toEqual(first.receipt);
    expect(fs.existsSync(path.join(offlineRoot, "data", "extensions", "demo-adapter", "index.mjs")))
      .toBe(true);
    await expectAdapterError(ensurePersisted(offlineRoot, {
      repository: "local",
      adapterId: "demo-adapter",
      packageSha256: pkg.packageSha256,
    }), "REPOSITORY_UNAVAILABLE");
  });

  it("非 MCP 包仅安装两个文件，services 缺省/空/http 且不请求或写入 gateway.yaml", async () => {
    const variants: PackageSpec[] = [
      { omitServices: true },
      { services: [] },
      { services: ["http"] },
    ];
    for (const spec of variants) {
      const { root, repoDir, pkg } = createLocalFixture(spec);
      // 若预检尝试读取 gateway.yaml，目录类型会立即触发读取失败。
      fs.mkdirSync(path.join(repoDir, "adapters", "demo-adapter", "gateway.yaml"));
      const first = await ensurePersisted(root, "local:demo-adapter");
      expect(first.changed).toBe(true);
      expect(first.receipt.packageSha256).toBe(pkg.packageSha256);
      expect(installedNames(root, "demo-adapter")).toEqual([
        ".installation.json",
        "adapter.json",
        "asg-extension.json",
        "index.mjs",
      ]);
      const reread = await readInstalledAdapter(root, "demo-adapter");
      expect(reread).toMatchObject({ changed: false, manifest: { id: "demo-adapter" } });
      const second = await ensurePersisted(root, "local:demo-adapter");
      expect(second.changed).toBe(false);
      expect(second.receipt).toEqual(first.receipt);
    }
  });

  it("旧索引可安装声明对象别名的包；别名不替代安装 ID，重读时仍保留", async () => {
    const object = { type: "note", aliases: ["memo-entry"], schema: { type: "object" } };
    const { root } = createLocalFixture({ manifest: { objects: [object] } });
    await expectAdapterError(ensurePersisted(root, "local:memo-entry"), "ADAPTER_NOT_FOUND");
    const first = await ensurePersisted(root, "local:demo-adapter");
    expect(first.manifest.objects).toEqual([object]);
    const reread = await readInstalledAdapter(root, "demo-adapter");
    expect(reread?.manifest.objects).toEqual([object]);
  });

  it("发现记录目标重新校验包摘要并支持首次安装与复用", async () => {
    const { root, pkg } = createLocalFixture();
    const target = {
      repository: "local",
      adapterId: "demo-adapter",
      packageSha256: pkg.packageSha256,
    };
    const first = await ensurePersisted(root, target);
    expect(first.changed).toBe(true);
    const second = await ensurePersisted(root, target);
    expect(second.changed).toBe(false);
    expect(second.receipt).toEqual(first.receipt);

    const changed = await captureError(ensurePersisted(root, {
      ...target,
      packageSha256: "0".repeat(64),
    }));
    expect(changed).toMatchObject({ code: "ADAPTER_CONFLICT" });
  });

  it("发现记录摘要与索引不一致时拒绝且不落盘", async () => {
    const { root, repoDir, pkg } = createLocalFixture();
    await expectAdapterError(ensurePersisted(root, {
      repository: "local",
      adapterId: "demo-adapter",
      packageSha256: "f".repeat(64),
    }), "ADAPTER_SNAPSHOT_CHANGED");
    expect(fs.existsSync(extensionDir(root, "demo-adapter"))).toBe(false);
    expect(extensionEntries(root)).toEqual([]);

    await ensurePersisted(root, {
      repository: "local",
      adapterId: "demo-adapter",
      packageSha256: pkg.packageSha256,
    });
    rewriteCatalog(repoDir, (entry) => {
      entry.packageSha256 = "a".repeat(64);
    });
    const reused = await ensurePersisted(root, {
      repository: "local",
      adapterId: "demo-adapter",
      packageSha256: pkg.packageSha256,
    });
    expect(reused.changed).toBe(false);
    expect(reused.receipt.packageSha256).toBe(pkg.packageSha256);
  });

  it("发现记录命中相同现有安装使用有效缓存且不访问来源", async () => {
    const { root, repoDir, pkg } = createLocalFixture();
    await ensurePersisted(root, {
      repository: "local",
      adapterId: "demo-adapter",
      packageSha256: pkg.packageSha256,
    });
    const cacheDir = path.join(root, "data", "repository-cache");
    const cacheFiles = fs.readdirSync(cacheDir);
    expect(cacheFiles.length).toBeGreaterThan(0);
    const cacheFile = path.join(cacheDir, cacheFiles[0]!);
    const before = fs.statSync(cacheFile);
    fs.rmSync(repoDir, { recursive: true, force: true });
    const reused = await ensurePersisted(root, {
      repository: "local",
      adapterId: "demo-adapter",
      packageSha256: pkg.packageSha256,
    });
    expect(reused.changed).toBe(false);
    const after = fs.statSync(cacheFile);
    expect(after.mtimeMs).toBe(before.mtimeMs);
    expect(after.ino).toBe(before.ino);
  });

  it("无包首次新安装即使已有旧缓存仍刷新索引并校验摘要", async () => {
    const root = tempRoot();
    const repoDir = path.join(root, "repo");
    const alpha = buildPackage({ id: "alpha-adapter", version: "1.0.0" });
    const beta = buildPackage({ id: "beta-adapter", version: "1.0.0" });
    writeRepositoryDir(repoDir, [alpha, beta]);
    writeRepositoriesYaml(root, { local: { path: repoDir } });
    await ensurePersisted(root, "local:alpha-adapter");
    rewriteCatalog(repoDir, (entry) => {
      if (entry.adapterId === "beta-adapter") entry.packageSha256 = "a".repeat(64);
    });
    await expectAdapterError(ensurePersisted(root, {
      repository: "local",
      adapterId: "beta-adapter",
      packageSha256: beta.packageSha256,
    }), "ADAPTER_SNAPSHOT_CHANGED");
    expect(fs.existsSync(extensionDir(root, "beta-adapter"))).toBe(false);
  });

  it("无收据旧目录按兼容读取返回 undefined，但安装拒绝覆盖", async () => {
    const { root } = createLocalFixture();
    const legacy = extensionDir(root, "demo-adapter");
    writeText(path.join(legacy, "asg-extension.json"), "{\"id\":\"demo-adapter\"}\n");

    expect(await readInstalledAdapter(root, "demo-adapter")).toBeUndefined();
    expect(await readAdapterReceipt(root, "demo-adapter")).toBeUndefined();
    await expectAdapterError(
      ensurePersisted(root, "local:demo-adapter"),
      "ADAPTER_CONFLICT",
    );
    expect(fs.readFileSync(path.join(legacy, "asg-extension.json"), "utf8")).toBe(
      "{\"id\":\"demo-adapter\"}\n",
    );
  });

  it("同 ID 来源变化、不同包与宿主已加载不同版本均冲突", async () => {
    const { root, repoDir, pkg } = createLocalFixture();
    const first = await ensurePersisted(root, "local:demo-adapter");

    const secondRepo = path.join(root, "other-repo");
    writeRepositoryDir(secondRepo, [pkg]);
    writeRepositoriesYaml(root, { local: { path: secondRepo } });
    await expectAdapterError(
      ensurePersisted(root, "local:demo-adapter"),
      "ADAPTER_CONFLICT",
    );

    writeRepositoriesYaml(root, { local: { path: repoDir } });
    const loadedDifferent = new Map<string, AdapterReceipt>([
      [
        "demo-adapter",
        {
          ...first.receipt,
          version: "2.0.0",
          packageSha256: "b".repeat(64),
        },
      ],
    ]);
    await expectAdapterError(
      ensurePersisted(root, "local:demo-adapter", undefined, loadedDifferent),
      "ADAPTER_CONFLICT",
    );

    const updated = buildPackage({ version: "1.1.0" });
    writeRepositoryDir(repoDir, [updated]);
    const offlineString = await ensurePersisted(root, "local:demo-adapter");
    expect(offlineString.receipt.version).toBe("1.0.0");
    expect(offlineString.changed).toBe(false);
    await expectAdapterError(ensurePersisted(root, {
      repository: "local",
      adapterId: "demo-adapter",
      packageSha256: updated.packageSha256,
    }), "ADAPTER_CONFLICT");
  });

  it("无安装时宿主已加载不同包也在 staging 前拒绝且清理", async () => {
    const { root, pkg } = createLocalFixture();
    const loaded = new Map<string, AdapterReceipt>([
      [
        "demo-adapter",
        {
          schemaVersion: 1,
          id: "demo-adapter",
          version: "9.9.9",
          repository: "local",
          origin: { type: "local", path: path.join(root, "else") },
          revision: "c".repeat(64),
          packageSha256: "c".repeat(64),
          installedAt: new Date().toISOString(),
        },
      ],
    ]);
    await expectAdapterError(
      ensurePersisted(root, "local:demo-adapter", undefined, loaded),
      "ADAPTER_CONFLICT",
    );
    expect(fs.existsSync(extensionDir(root, "demo-adapter"))).toBe(false);
    expect(extensionEntries(root)).toEqual([]);
    expect(pkg.packageSha256).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("V1 适配器完整性与配置校验", () => {
  it("adapter.json 或安装文件摘要不符报 ADAPTER_INTEGRITY_FAILED", async () => {
    const { root, repoDir } = createLocalFixture();
    const adapterFile = path.join(repoDir, "adapters", "demo-adapter", "adapter.json");
    fs.appendFileSync(adapterFile, " ");
    await expectAdapterError(
      ensurePersisted(root, "local:demo-adapter"),
      "ADAPTER_INTEGRITY_FAILED",
    );

    const second = createLocalFixture();
    fs.appendFileSync(
      path.join(second.repoDir, "adapters", "demo-adapter", "index.mjs"),
      "// tampered\n",
    );
    await expectAdapterError(
      ensurePersisted(second.root, "local:demo-adapter"),
      "ADAPTER_INTEGRITY_FAILED",
    );
  });

  it("索引元数据与 adapter.json/manifest 不一致报完整性错误", async () => {
    const { root } = createLocalFixture({ catalogVersion: "2.0.0" });
    await expectAdapterError(
      ensurePersisted(root, "local:demo-adapter"),
      "ADAPTER_INTEGRITY_FAILED",
    );

    const manifestMismatch = createLocalFixture({
      manifest: { entry: "other.mjs" },
    });
    await expectAdapterError(
      ensurePersisted(manifestMismatch.root, "local:demo-adapter"),
      "ADAPTER_INTEGRITY_FAILED",
    );

    const idMismatch = createLocalFixture({
      manifest: { id: "other-adapter" },
    });
    await expectAdapterError(
      ensurePersisted(idMismatch.root, "local:demo-adapter"),
      "ADAPTER_INTEGRITY_FAILED",
    );
  });

  it("schema_version、kind 与 gateway_min 不兼容报 ADAPTER_INCOMPATIBLE", async () => {
    const schema = createLocalFixture({ schemaVersion: 2 });
    await expectAdapterError(
      ensurePersisted(schema.root, "local:demo-adapter"),
      "ADAPTER_INCOMPATIBLE",
    );
    const kind = createLocalFixture({ kind: "config" });
    await expectAdapterError(
      ensurePersisted(kind.root, "local:demo-adapter"),
      "ADAPTER_INCOMPATIBLE",
    );
    const gateway = createLocalFixture({ gatewayMin: "99.0.0" });
    await expectAdapterError(
      ensurePersisted(gateway.root, "local:demo-adapter"),
      "ADAPTER_INCOMPATIBLE",
    );
  });

  it("私有 gateway.yaml 为空或有非法顶层字段时报 ADAPTER_CONFIG_INVALID", async () => {
    const badYaml = createLocalFixture({ gatewayYaml: "{}\n" });
    await expectAdapterError(
      ensurePersisted(badYaml.root, "local:demo-adapter"),
      "ADAPTER_CONFIG_INVALID",
    );
    const extraTop = createLocalFixture({
      gatewayYaml: `${defaultGatewayYaml("demo-adapter")}extra: true\n`,
    });
    await expectAdapterError(
      ensurePersisted(extraTop.root, "local:demo-adapter"),
      "ADAPTER_CONFIG_INVALID",
    );
  });

  it("manifest.services 与 adapter.json files 的 gateway.yaml 声明错配均报完整性失败", async () => {
    const extraDeclared = createLocalFixture({
      services: ["http"],
      gatewayYaml: defaultGatewayYaml("demo-adapter"),
    });
    await expectAdapterError(
      ensurePersisted(extraDeclared.root, "local:demo-adapter"),
      "ADAPTER_INTEGRITY_FAILED",
    );
    expect(fs.existsSync(extensionDir(extraDeclared.root, "demo-adapter"))).toBe(false);

    const missingDeclared = createLocalFixture();
    rewritePackageAdapterMeta(missingDeclared.repoDir, "demo-adapter", (meta) => {
      const files = meta.files;
      if (typeof files === "object" && files !== null && !Array.isArray(files)) {
        delete (files as Record<string, unknown>)["gateway.yaml"];
      }
    });
    await expectAdapterError(
      ensurePersisted(missingDeclared.root, "local:demo-adapter"),
      "ADAPTER_INTEGRITY_FAILED",
    );
    expect(fs.existsSync(extensionDir(missingDeclared.root, "demo-adapter"))).toBe(false);
  });

  it("含 mcp 的混合服务包必须带 gateway.yaml 并继续严格校验私有 MCP", async () => {
    const mixed = createLocalFixture({ services: ["http", "mcp"] });
    const installed = await ensurePersisted(mixed.root, "local:demo-adapter");
    expect(installed.changed).toBe(true);
    expect(installedNames(mixed.root, "demo-adapter")).toEqual([
      ".installation.json",
      "adapter.json",
      "asg-extension.json",
      "gateway.yaml",
      "index.mjs",
    ]);
    const reread = await readInstalledAdapter(mixed.root, "demo-adapter");
    expect(reread?.manifest.services).toEqual(["http", "mcp"]);

    const badYaml = createLocalFixture({
      services: ["http", "mcp"],
      gatewayYaml: "{}\n",
    });
    await expectAdapterError(
      ensurePersisted(badYaml.root, "local:demo-adapter"),
      "ADAPTER_CONFIG_INVALID",
    );

    const missingFile = createLocalFixture({ services: ["http", "mcp"] });
    fs.rmSync(path.join(missingFile.repoDir, "adapters", "demo-adapter", "gateway.yaml"));
    await expectAdapterError(
      ensurePersisted(missingFile.root, "local:demo-adapter"),
      "ADAPTER_INTEGRITY_FAILED",
    );
  });

  it("安装重读严格核对实际文件集合：非 MCP 多出 gateway.yaml 被拒绝", async () => {
    const nonMcp = createLocalFixture({ services: ["http"] });
    const installed = await ensurePersisted(nonMcp.root, "local:demo-adapter");
    writeText(
      path.join(installed.dir, "gateway.yaml"),
      defaultGatewayYaml("demo-adapter"),
    );
    await expectAdapterError(
      readInstalledAdapter(nonMcp.root, "demo-adapter"),
      "ADAPTER_INTEGRITY_FAILED",
    );
    await expectAdapterError(
      ensurePersisted(nonMcp.root, "local:demo-adapter"),
      "ADAPTER_INTEGRITY_FAILED",
    );
    fs.rmSync(path.join(installed.dir, "gateway.yaml"));
    const reread = await readInstalledAdapter(nonMcp.root, "demo-adapter");
    expect(reread?.manifest.id).toBe("demo-adapter");
  });

  it("仓库禁用或不存在报 REPOSITORY_NOT_FOUND，非法 declaration 报 REPOSITORY_INVALID", async () => {
    const { root, repoDir } = createLocalFixture();
    writeRepositoriesYaml(root, { local: { path: repoDir, enabled: false } });
    await expectAdapterError(
      ensurePersisted(root, "local:demo-adapter"),
      "REPOSITORY_NOT_FOUND",
    );
    await expectAdapterError(
      ensurePersisted(root, "missing:demo-adapter"),
      "REPOSITORY_NOT_FOUND",
    );
    writeText(path.join(root, "repositories.yaml"), "version: 2\nrepositories: {}\n");
    await expectAdapterError(
      ensurePersisted(root, "local:demo-adapter"),
      "REPOSITORY_INVALID",
    );
  });

  it("缺失包文件或符号链接报 ADAPTER_INTEGRITY_FAILED", async () => {
    const missing = createLocalFixture();
    fs.rmSync(path.join(missing.repoDir, "adapters", "demo-adapter", "gateway.yaml"));
    await expectAdapterError(
      ensurePersisted(missing.root, "local:demo-adapter"),
      "ADAPTER_INTEGRITY_FAILED",
    );
    const symlink = createLocalFixture();
    const target = path.join(symlink.repoDir, "outside.mjs");
    writeText(target, "export const fetch = {};\n");
    const link = path.join(symlink.repoDir, "adapters", "demo-adapter", "index.mjs");
    fs.rmSync(link);
    fs.symlinkSync(target, link);
    await expectAdapterError(
      ensurePersisted(symlink.root, "local:demo-adapter"),
      "ADAPTER_INTEGRITY_FAILED",
    );
  });

  it("安装后篡改收据、文件或增加额外条目会被读取与安装拒绝", async () => {
    const { root } = createLocalFixture();
    const first = await ensurePersisted(root, "local:demo-adapter");

    fs.appendFileSync(path.join(first.dir, "index.mjs"), "// tampered\n");
    await expectAdapterError(
      readInstalledAdapter(root, "demo-adapter"),
      "ADAPTER_INTEGRITY_FAILED",
    );
    await expectAdapterError(
      ensurePersisted(root, "local:demo-adapter"),
      "ADAPTER_INTEGRITY_FAILED",
    );

    const second = createLocalFixture();
    const secondInstalled = await ensurePersisted(second.root, "local:demo-adapter");
    writeText(path.join(secondInstalled.dir, ".installation.json"), "{broken");
    await expectAdapterError(
      readAdapterReceipt(second.root, "demo-adapter"),
      "ADAPTER_INTEGRITY_FAILED",
    );
    await expectAdapterError(
      readInstalledAdapter(second.root, "demo-adapter"),
      "ADAPTER_INTEGRITY_FAILED",
    );

    const third = createLocalFixture();
    const thirdInstalled = await ensurePersisted(third.root, "local:demo-adapter");
    writeText(path.join(thirdInstalled.dir, "README.md"), "unexpected\n");
    await expectAdapterError(
      readInstalledAdapter(third.root, "demo-adapter"),
      "ADAPTER_INTEGRITY_FAILED",
    );
  });

  it("收据 origin 字段损坏与包内文件缺失被拒绝", async () => {
    const { root } = createLocalFixture();
    const installed = await ensurePersisted(root, "local:demo-adapter");
    const receiptPath = path.join(installed.dir, ".installation.json");
    const receipt = JSON.parse(fs.readFileSync(receiptPath, "utf8")) as Record<string, unknown>;
    receipt.origin = { type: "github", repo: "owner/repo" };
    receipt.revision = "short";
    writeText(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`);
    await expectAdapterError(
      readAdapterReceipt(root, "demo-adapter"),
      "ADAPTER_INTEGRITY_FAILED",
    );

    const missing = createLocalFixture();
    const missingInstalled = await ensurePersisted(missing.root, "local:demo-adapter");
    fs.rmSync(path.join(missingInstalled.dir, "gateway.yaml"));
    await expectAdapterError(
      readInstalledAdapter(missing.root, "demo-adapter"),
      "ADAPTER_INTEGRITY_FAILED",
    );
  });
});

describe("V1 适配器 gateway_min 发行候选基线例外", () => {
  afterEach(() => {
    gatewayVersion.value = "0.7.0";
  });

  it("0.7.0-rc.1 接受精确 gateway_min 0.7.0，拒绝 0.7.1 与 0.7.0-rc.2", async () => {
    gatewayVersion.value = "0.7.0-rc.1";

    const accepted = createLocalFixture({ gatewayMin: "0.7.0" });
    const installed = await ensurePersisted(accepted.root, "local:demo-adapter");
    expect(installed.changed).toBe(true);

    const higher = createLocalFixture({ gatewayMin: "0.7.1" });
    await expectAdapterError(
      ensurePersisted(higher.root, "local:demo-adapter"),
      "ADAPTER_INCOMPATIBLE",
    );

    const nextRc = createLocalFixture({ gatewayMin: "0.7.0-rc.2" });
    await expectAdapterError(
      ensurePersisted(nextRc.root, "local:demo-adapter"),
      "ADAPTER_INCOMPATIBLE",
    );
  });

  it("稳定版 0.7.0 接受 gateway_min 0.7.0 并拒绝更高版本", async () => {
    gatewayVersion.value = "0.7.0";

    const accepted = createLocalFixture({ gatewayMin: "0.7.0" });
    const installed = await ensurePersisted(accepted.root, "local:demo-adapter");
    expect(installed.changed).toBe(true);

    const higher = createLocalFixture({ gatewayMin: "0.7.1" });
    await expectAdapterError(
      ensurePersisted(higher.root, "local:demo-adapter"),
      "ADAPTER_INCOMPATIBLE",
    );
  });

  it("例外仅限本轮 0.7.0-rc.N，不放行 dev 或其他版本候选", async () => {
    gatewayVersion.value = "0.7.0-rc.2";
    const rc2 = createLocalFixture({ gatewayMin: "0.7.0" });
    const installed = await ensurePersisted(rc2.root, "local:demo-adapter");
    expect(installed.changed).toBe(true);

    gatewayVersion.value = "0.7.0-dev.1";
    const dev = createLocalFixture({ gatewayMin: "0.7.0" });
    await expectAdapterError(
      ensurePersisted(dev.root, "local:demo-adapter"),
      "ADAPTER_INCOMPATIBLE",
    );

    gatewayVersion.value = "0.7.1-rc.1";
    const nextReleaseRc = createLocalFixture({ gatewayMin: "0.7.1" });
    await expectAdapterError(
      ensurePersisted(nextReleaseRc.root, "local:demo-adapter"),
      "ADAPTER_INCOMPATIBLE",
    );
  });
});

describe("Release 兼容路径与 V1 安装隔离", () => {
  const RELEASE_MANIFEST = {
    id: "demo-adapter",
    name: "Demo Release",
    version: "1.0.0",
    api_version: 2,
    provides: ["fetch"],
    entry: "index.mjs",
  };

  function fakeInstallDeps() {
    const manifestText = `${JSON.stringify(RELEASE_MANIFEST)}\n`;
    const entryText = "export const fetch = {};\n";
    const release = {
      tag_name: "v1.0.0",
      assets: [
        { name: "asg-extension.json", browser_download_url: "https://example.test/asg-extension.json" },
        { name: "index.mjs", browser_download_url: "https://example.test/index.mjs" },
        { name: "SHA256SUMS", browser_download_url: "https://example.test/SHA256SUMS" },
      ],
    };
    const contents: Record<string, string> = {
      "asg-extension.json": manifestText,
      "index.mjs": entryText,
      SHA256SUMS: `${sha256(manifestText)}  asg-extension.json\n${sha256(entryText)}  index.mjs\n`,
    };
    return {
      fetchJson: vi.fn(async () => release),
      download: vi.fn(async (url: string, dest: string) => {
        const name = url.split("/").pop()!;
        writeText(dest, contents[name]!);
        return dest;
      }),
      sha256File: vi.fn(async (file: string) => sha256(fs.readFileSync(file, "utf8"))),
      random: () => "release",
    };
  }

  it("Release 安装拒绝覆盖 V1 仓库安装并保留原文件", async () => {
    const { root } = createLocalFixture();
    const installed = await ensurePersisted(root, "local:demo-adapter");
    const before = fs.readFileSync(path.join(installed.dir, ".installation.json"), "utf8");
    const deps = fakeInstallDeps();
    await expect(
      installExtension({ root, repo: "owner/demo", deps }),
    ).rejects.toMatchObject({ code: "PLUGIN_FAILED" });
    expect(fs.readFileSync(path.join(installed.dir, ".installation.json"), "utf8")).toBe(before);
    expect(fs.readFileSync(path.join(installed.dir, "index.mjs"), "utf8")).toBe(
      "export const fetch = {};\n",
    );
  });
});
