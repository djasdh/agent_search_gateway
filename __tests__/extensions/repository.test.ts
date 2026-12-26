import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AdapterError,
  HTTPS_REQUEST_TIMEOUT_MS,
  MAX_PACKAGE_FILE_BYTES,
  addRepository,
  getRepository,
  listRepositories,
  readPackageFile,
  readRepository,
  removeRepository,
  setRepositoryEnabled,
  type CatalogEntry,
  type Origin,
  type Repository,
} from "../../src/extensions/repository/index.js";

const tempDirs: string[] = [];
const savedGithubToken = process.env.GITHUB_TOKEN;
const savedGhToken = process.env.GH_TOKEN;

const ADAPTER_ID = "demo-adapters";
const PACKAGE_BYTES: Record<string, string> = {
  "adapter.json": '{\n  "schema_version": 1,\n  "id": "demo-adapters"\n}\n',
  "asg-extension.json": '{"id":"demo-adapters","raw":true}\n',
  "index.mjs": "export const marker = 'raw-bytes';\n",
  "gateway.yaml": "search:\n  sources: {}\n",
};

function tempRoot(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "asg-repository-"));
  tempDirs.push(dir);
  return dir;
}

function writeText(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, "utf8");
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function validEntry(overrides: Partial<CatalogEntry> = {}): CatalogEntry {
  return {
    adapterId: ADAPTER_ID,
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
    gatewayMin: "0.6.2",
    packageSha256: sha256(PACKAGE_BYTES["adapter.json"]!),
    requires: { commands: ["npx"], credentials: ["NOTES_API_KEY"] },
    capabilities: [
      {
        tool: "object",
        sourceId: ADAPTER_ID,
        capability: {
          type: "note",
          searchable: false,
          description: "一条笔记",
          refSyntax: "demo-adapters@note=<id>",
          examples: ["demo-adapters@note=42"],
        },
      },
      {
        tool: "search",
        sourceId: "gateway.search:demo-adapters",
        capability: {
          category: "general",
          requiresQuery: true,
          description: "笔记搜索",
          aliases: ["notes"],
          examples: ["周报"],
        },
      },
      {
        tool: "fetch",
        sourceId: ADAPTER_ID,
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

function repositoryDocument(): string {
  return JSON.stringify({
    schema_version: 1,
    name: "测试仓库",
    description: "离线测试仓库",
    catalog: "catalog/index.json",
  });
}

function writePackageFiles(dir: string, id: string = ADAPTER_ID): void {
  for (const [name, text] of Object.entries(PACKAGE_BYTES)) {
    writeText(path.join(dir, "adapters", id, name), text);
  }
}

function createLocalRepo(
  dir: string,
  entry: CatalogEntry = validEntry(),
  document: string = repositoryDocument(),
): void {
  writeText(path.join(dir, "repository.json"), document);
  writeText(path.join(dir, "catalog", "index.json"), JSON.stringify([entry]));
  writePackageFiles(dir, entry.adapterId);
}

function localRepo(originPath: string, name: string = "team", ref?: string): Repository {
  const repository: Repository = {
    name,
    origin: { type: "local", path: originPath },
    enabled: true,
  };
  if (ref !== undefined) repository.ref = ref;
  return repository;
}

function githubRepo(repo: string, ref?: string, name: string = "team"): Repository {
  const repository: Repository = {
    name,
    origin: { type: "github", repo },
    enabled: true,
  };
  if (ref !== undefined) repository.ref = ref;
  return repository;
}

function repoOfOrigin(origin: Origin, name: string = "team", ref?: string): Repository {
  const repository: Repository = { name, origin, enabled: true };
  if (ref !== undefined) repository.ref = ref;
  return repository;
}

async function errorOf(promise: Promise<unknown>): Promise<AdapterError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof AdapterError) return error;
    throw error;
  }
  throw new Error("预期操作失败但实际成功");
}

async function expectCode(promise: Promise<unknown>, code: string): Promise<void> {
  const error = await errorOf(promise);
  expect(error.code).toBe(code);
}

async function expectAbort(promise: Promise<unknown>): Promise<void> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).name).toBe("AbortError");
    return;
  }
  throw new Error("预期取消但实际成功");
}

function jsonResponse(value: unknown, status: number = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function textResponse(text: string, status: number = 200): Response {
  return new Response(text, { status });
}

interface FetchCall {
  url: string;
  headers: Headers;
  init?: RequestInit;
}

type Route = (call: FetchCall) => Response | Promise<Response>;

function stubFetch(routes: Record<string, Route>): FetchCall[] {
  const calls: FetchCall[] = [];
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const call: FetchCall = { url, headers: new Headers(init?.headers), init };
    calls.push(call);
    const route = routes[url];
    if (!route) return new Response("not found", { status: 404 });
    return route(call);
  });
  return calls;
}

/** 只在请求实际到达后推进模拟时钟，避免磁盘读取与测试调度竞争。 */
function observeRoute(route: Route) {
  let notify!: () => void;
  const started = new Promise<void>((resolve) => { notify = resolve; });
  return {
    started,
    handle(call: FetchCall) {
      notify();
      return route(call);
    },
  };
}

function cacheFilesOf(root: string): string[] {
  const dir = path.join(root, "data", "repository-cache");
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir)
    .filter((name) => name.endsWith(".json"))
    .map((name) => path.join(dir, name));
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  if (savedGithubToken === undefined) delete process.env.GITHUB_TOKEN;
  else process.env.GITHUB_TOKEN = savedGithubToken;
  if (savedGhToken === undefined) delete process.env.GH_TOKEN;
  else process.env.GH_TOKEN = savedGhToken;
});

describe("仓库配置与别名管理", () => {
  it("缺省提供内置 official，并支持三类来源的增删启停", async () => {
    const root = tempRoot();
    const fixture = path.join(root, "fixtures", "local-repo");
    createLocalRepo(fixture);

    expect(await listRepositories(root)).toEqual([
      {
        name: "official",
        origin: { type: "github", repo: "djasdh/asg-adapters" },
        ref: "main",
        enabled: true,
      },
    ]);

    const local = await addRepository(root, "team", fixture);
    expect(local).toMatchObject({
      name: "team",
      origin: { type: "local", path: fixture },
      enabled: true,
    });
    const gh = await addRepository(root, "gh", "Acme/Adapters", "v1.2.0");
    expect(gh).toEqual(githubRepo("acme/adapters", "v1.2.0", "gh"));
    const https = await addRepository(root, "site", "https://example.test/static/");
    expect(https).toEqual(repoOfOrigin({ type: "https", url: "https://example.test/static" }, "site"));

    expect((await listRepositories(root)).map((item) => item.name)).toEqual([
      "official",
      "team",
      "gh",
      "site",
    ]);
    expect((await getRepository(root, "gh")).ref).toBe("v1.2.0");

    await setRepositoryEnabled(root, "team", false);
    const listed = await listRepositories(root);
    expect(listed.find((item) => item.name === "team")?.enabled).toBe(false);
    await expectCode(getRepository(root, "team"), "REPOSITORY_NOT_FOUND");

    await removeRepository(root, "team");
    await expectCode(removeRepository(root, "official"), "REPOSITORY_INVALID");
    await expectCode(getRepository(root, "team"), "REPOSITORY_NOT_FOUND");

    await setRepositoryEnabled(root, "official", false);
    await expectCode(getRepository(root, "official"), "REPOSITORY_NOT_FOUND");
    expect((await listRepositories(root)).find((item) => item.name === "official")?.enabled).toBe(false);
  });

  it("配置中的相对本地路径按配置根解析", async () => {
    const root = tempRoot();
    const fixture = path.join(root, "repo fixture");
    createLocalRepo(fixture);
    writeText(
      path.join(root, "repositories.yaml"),
      [
        "version: 1",
        "repositories:",
        "  team:",
        "    type: local",
        "    path: ./repo fixture",
        "    enabled: true",
        "",
      ].join("\n"),
    );
    const team = await getRepository(root, "team");
    expect(team.origin).toEqual({ type: "local", path: fixture });
  });

  it.each([
    ["不支持的版本", "version: 2\nrepositories: {}\n"],
    ["未知顶层字段", "version: 1\nrepositories: {}\nextra: true\n"],
    ["缺少 type", "version: 1\nrepositories:\n  team:\n    path: /tmp\n"],
    ["未知仓库字段", "version: 1\nrepositories:\n  team:\n    type: https\n    url: https://x.test\n    ref: main\n"],
    ["official 改源", "version: 1\nrepositories:\n  official:\n    type: github\n    repo: other/repo\n    ref: main\n"],
    ["非法仓库名", "version: 1\nrepositories:\n  Bad:\n    type: https\n    url: https://x.test\n"],
    ["非法官方 ref", "version: 1\nrepositories:\n  official:\n    type: github\n    repo: djasdh/asg-adapters\n    ref: dev\n"],
    ["原型链类型 constructor", "version: 1\nrepositories:\n  team:\n    type: constructor\n    url: https://x.test\n"],
    ["原型链类型 __proto__", "version: 1\nrepositories:\n  team:\n    type: __proto__\n    url: https://x.test\n"],
    ["原型链类型 toString", "version: 1\nrepositories:\n  team:\n    type: toString\n    url: https://x.test\n"],
  ])("拒绝非法配置 schema：%s", async (_title, text) => {
    const root = tempRoot();
    writeText(path.join(root, "repositories.yaml"), text);
    await expectCode(listRepositories(root), "REPOSITORY_INVALID");
  });

  it("并发写入配置由写锁串行化，不丢更新", async () => {
    const root = tempRoot();
    const fixture = path.join(root, "fixture");
    createLocalRepo(fixture);
    const names = ["repo-one", "repo-two", "repo-three", "repo-four"];
    await Promise.all(names.map((name) => addRepository(root, name, fixture)));
    const listed = (await listRepositories(root)).map((item) => item.name);
    expect(listed).toEqual(["official", ...names]);
  });

  it("拒绝非法新增来源与 official 改源", async () => {
    const root = tempRoot();
    await expectCode(addRepository(root, "team", "http://example.test/repo"), "REPOSITORY_INVALID");
    await expectCode(addRepository(root, "team", "https://example.test/repo", "main"), "REPOSITORY_INVALID");
    await expectCode(addRepository(root, "team", "owner/repo", "../bad"), "REPOSITORY_INVALID");
    await expectCode(addRepository(root, "team", "./does-not-exist"), "REPOSITORY_INVALID");
    await expectCode(addRepository(root, "official", "other/repo"), "REPOSITORY_INVALID");
    const official = await addRepository(root, "official", "djasdh/asg-adapters");
    expect(official.ref).toBe("main");
  });
});

describe("本地仓库读取、缓存与包文件", () => {
  it("读取本地仓库并通过四文件白名单读取原始字节", async () => {
    const root = tempRoot();
    const fixture = path.join(root, "repo");
    createLocalRepo(fixture);
    const repo = await addRepository(root, "team", fixture);
    const snapshot = await readRepository(root, repo);
    expect(snapshot.repository.name).toBe("team");
    expect(snapshot.revision).toBeUndefined();
    expect(snapshot.entries).toEqual([validEntry()]);

    for (const [name, text] of Object.entries(PACKAGE_BYTES)) {
      const bytes = await readPackageFile(snapshot, ADAPTER_ID, name);
      expect(bytes.equals(Buffer.from(text, "utf8"))).toBe(true);
    }
    await expectCode(readPackageFile(snapshot, ADAPTER_ID, "README.md"), "ADAPTER_INTEGRITY_FAILED");
    await expectCode(readPackageFile(snapshot, ADAPTER_ID, "../adapter.json"), "ADAPTER_INTEGRITY_FAILED");
    await expectCode(readPackageFile(snapshot, "other-adapter", "adapter.json"), "ADAPTER_NOT_FOUND");
  });

  it("拒绝缺失、符号链接与超长包文件", async () => {
    const root = tempRoot();
    const fixture = path.join(root, "repo");
    createLocalRepo(fixture);
    const snapshot = await readRepository(root, localRepo(fixture));

    fs.rmSync(path.join(fixture, "adapters", ADAPTER_ID, "index.mjs"));
    await expectCode(readPackageFile(snapshot, ADAPTER_ID, "index.mjs"), "ADAPTER_INTEGRITY_FAILED");

    const target = path.join(root, "outside.yaml");
    writeText(target, "outside\n");
    const gatewayPath = path.join(fixture, "adapters", ADAPTER_ID, "gateway.yaml");
    fs.rmSync(gatewayPath);
    fs.symlinkSync(target, gatewayPath);
    await expectCode(readPackageFile(snapshot, ADAPTER_ID, "gateway.yaml"), "ADAPTER_INTEGRITY_FAILED");

    const bigPath = path.join(fixture, "adapters", ADAPTER_ID, "adapter.json");
    fs.rmSync(gatewayPath);
    fs.writeFileSync(bigPath, Buffer.alloc(MAX_PACKAGE_FILE_BYTES + 1, 0x61));
    await expectCode(readPackageFile(snapshot, ADAPTER_ID, "adapter.json"), "ADAPTER_INTEGRITY_FAILED");
  });

  it("默认命中缓存，显式刷新更新；刷新失败回退旧缓存并告警", async () => {
    const root = tempRoot();
    const fixture = path.join(root, "repo");
    createLocalRepo(fixture);
    const repo = localRepo(fixture);
    const first = await readRepository(root, repo);
    expect(first.entries[0]?.version).toBe("1.2.0");
    expect(first.fallback).toBeUndefined();

    writeText(
      path.join(fixture, "catalog", "index.json"),
      JSON.stringify([validEntry({ version: "1.3.0" })]),
    );
    const cached = await readRepository(root, repo);
    expect(cached.entries[0]?.version).toBe("1.2.0");
    expect(cached.fallback).toBeUndefined();

    const refreshed = await readRepository(root, repo, { refresh: true });
    expect(refreshed.entries[0]?.version).toBe("1.3.0");
    expect(refreshed.fallback).toBeUndefined();

    writeText(path.join(fixture, "repository.json"), "{ broken");
    const warn = vi.fn();
    const fallback = await readRepository(root, repo, { refresh: true, warn });
    expect(fallback.entries[0]?.version).toBe("1.3.0");
    expect(fallback.fallback).toBe(true);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(cacheFilesOf(root)).toHaveLength(1);
  });

  it("损坏来源普通读取报错；损坏缓存普通读取报错，显式刷新可重建", async () => {
    const root = tempRoot();
    const fixture = path.join(root, "repo");
    createLocalRepo(fixture, validEntry(), "{ broken");
    await expectCode(readRepository(root, localRepo(fixture)), "REPOSITORY_INVALID");

    const goodRoot = tempRoot();
    const goodFixture = path.join(goodRoot, "repo");
    createLocalRepo(goodFixture);
    const goodRepo = localRepo(goodFixture);
    await readRepository(goodRoot, goodRepo);
    const cacheFiles = cacheFilesOf(goodRoot);
    expect(cacheFiles).toHaveLength(1);
    fs.writeFileSync(cacheFiles[0]!, "not-json", "utf8");
    await expectCode(readRepository(goodRoot, goodRepo), "REPOSITORY_INVALID");

    const warn = vi.fn();
    const repaired = await readRepository(goodRoot, goodRepo, { refresh: true, warn });
    expect(repaired.entries[0]?.version).toBe("1.2.0");
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("缓存损坏"));
    const after = await readRepository(goodRoot, goodRepo);
    expect(after.entries[0]?.version).toBe("1.2.0");
    expect(() => JSON.parse(fs.readFileSync(cacheFiles[0]!, "utf8"))).not.toThrow();
  });

  it("不同 origin 的同名仓库不复用缓存", async () => {
    const root = tempRoot();
    const dirA = path.join(root, "repo-a");
    const dirB = path.join(root, "repo-b");
    createLocalRepo(dirA, validEntry({ version: "1.2.0" }));
    createLocalRepo(dirB, validEntry({ version: "1.2.1" }));

    const a = await readRepository(root, localRepo(dirA));
    const b = await readRepository(root, localRepo(dirB));
    expect(a.entries[0]?.version).toBe("1.2.0");
    expect(b.entries[0]?.version).toBe("1.2.1");
    expect(cacheFilesOf(root)).toHaveLength(2);
  });

  it("静态索引拒绝非法对象别名和未声明的对象参数字段", async () => {
    const root = tempRoot();
    for (const extra of [{ aliases: "条目" }, { aliases: [1] }, { aliases: [" "] }, { params: [] }]) {
      const dir = fs.mkdtempSync(path.join(root, "case-"));
      createLocalRepo(dir);
      const entry = validEntry();
      Object.assign(entry.capabilities[0]!.capability, extra);
      writeText(path.join(dir, "catalog", "index.json"), JSON.stringify([entry]));
      await expectCode(readRepository(root, localRepo(dir)), "REPOSITORY_INVALID");
    }
  });

  it("仓库声明缺失、索引字段非法或能力违反契约均报 REPOSITORY_INVALID", async () => {
    const root = tempRoot();
    const fixture = path.join(root, "repo");
    createLocalRepo(fixture);
    const badCases: Array<{ mutate: (dir: string) => void }> = [
      { mutate: (dir) => fs.rmSync(path.join(dir, "repository.json")) },
      { mutate: (dir) => writeText(path.join(dir, "catalog", "index.json"), "{}") },
      {
        mutate: (dir) => writeText(
          path.join(dir, "catalog", "index.json"),
          JSON.stringify([validEntry({ capabilities: [] })]),
        ),
      },
      {
        mutate: (dir) => writeText(
          path.join(dir, "catalog", "index.json"),
          JSON.stringify([validEntry({
            capabilities: [{
              tool: "object",
              sourceId: "another-adapter",
              capability: { type: "note", searchable: true },
            }],
          })]),
        ),
      },
      {
        mutate: (dir) => writeText(
          path.join(dir, "catalog", "index.json"),
          JSON.stringify([validEntry({ packageSha256: "ABC" })]),
        ),
      },
      {
        mutate: (dir) => writeText(
          path.join(dir, "catalog", "index.json"),
          JSON.stringify([validEntry({ version: "01.2.3" })]),
        ),
      },
    ];
    for (const item of badCases) {
      const dir = fs.mkdtempSync(path.join(root, "case-"));
      createLocalRepo(dir);
      item.mutate(dir);
      await expectCode(readRepository(root, localRepo(dir)), "REPOSITORY_INVALID");
    }
  });

  it("预取消信号按调用方中止语义传播", async () => {
    const fixture = path.join(tempRoot(), "repo");
    createLocalRepo(fixture);
    const snapshot = await readRepository(tempRoot(), localRepo(fixture));
    const controller = new AbortController();
    controller.abort();
    await expectAbort(readRepository(tempRoot(), localRepo(fixture), { signal: controller.signal }));
    await expectAbort(readPackageFile(snapshot, ADAPTER_ID, "index.mjs", controller.signal));
  });
});

describe("HTTPS 静态仓库与安全约束", () => {
  const base = "https://example.test/static";
  const packageUrl = (file: string) => `${base}/adapters/${ADAPTER_ID}/${file}`;

  function baseRoutes(entries: CatalogEntry[] = [validEntry()]): Record<string, Route> {
    const routes: Record<string, Route> = {
      [`${base}/repository.json`]: () => textResponse(repositoryDocument()),
      [`${base}/catalog/index.json`]: () => jsonResponse(entries),
    };
    for (const [name, text] of Object.entries(PACKAGE_BYTES)) {
      routes[packageUrl(name)] = () => textResponse(text);
    }
    return routes;
  }

  it("读取 HTTPS 仓库与包文件，按原始字节返回且不携带认证头", async () => {
    const routes = baseRoutes();
    routes[packageUrl("index.mjs")] = () => new Response(
      Buffer.from(PACKAGE_BYTES["index.mjs"]!, "utf8"),
      { status: 200 },
    );
    const calls = stubFetch(routes);
    const root = tempRoot();
    const repo = repoOfOrigin({ type: "https", url: base });
    const snapshot = await readRepository(root, repo);
    expect(snapshot.revision).toBeUndefined();
    expect(snapshot.entries[0]?.adapterId).toBe(ADAPTER_ID);
    const bytes = await readPackageFile(snapshot, ADAPTER_ID, "index.mjs");
    expect(bytes.equals(Buffer.from(PACKAGE_BYTES["index.mjs"]!, "utf8"))).toBe(true);
    expect(calls.every((call) => call.headers.get("authorization") === null)).toBe(true);
  });

  it("拒绝降级、凭据重定向与超限响应", async () => {
    const root = tempRoot();
    const repo = repoOfOrigin({ type: "https", url: base });

    const downgrade: Record<string, Route> = {
      [`${base}/repository.json`]: () => new Response(null, {
        status: 302,
        headers: { location: "http://example.test/repository.json" },
      }),
    };
    stubFetch(downgrade);
    await expectCode(readRepository(root, repo), "REPOSITORY_UNAVAILABLE");

    const credentialsRoute: Record<string, Route> = {
      [`${base}/repository.json`]: () => new Response(null, {
        status: 302,
        headers: { location: "https://user:pass@example.test/repository.json" },
      }),
    };
    stubFetch(credentialsRoute);
    await expectCode(readRepository(root, repo), "REPOSITORY_UNAVAILABLE");
  });

  it("包文件拒绝不安全重定向、404 与超长内容", async () => {
    const root = tempRoot();
    const repo = repoOfOrigin({ type: "https", url: base });
    const routes = baseRoutes();
    stubFetch(routes);
    const snapshot = await readRepository(root, repo);

    routes[packageUrl("index.mjs")] = () => new Response(null, {
      status: 302,
      headers: { location: "http://example.test/index.mjs" },
    });
    await expectCode(readPackageFile(snapshot, ADAPTER_ID, "index.mjs"), "ADAPTER_INTEGRITY_FAILED");

    routes[packageUrl("gateway.yaml")] = () => new Response("missing", { status: 404 });
    await expectCode(readPackageFile(snapshot, ADAPTER_ID, "gateway.yaml"), "ADAPTER_INTEGRITY_FAILED");

    routes[packageUrl("adapter.json")] = () => new Response("x", {
      status: 200,
      headers: { "content-length": String(MAX_PACKAGE_FILE_BYTES + 1) },
    });
    await expectCode(readPackageFile(snapshot, ADAPTER_ID, "adapter.json"), "ADAPTER_INTEGRITY_FAILED");
  });

  it("网络失败无缓存报 REPOSITORY_UNAVAILABLE，外部中止原样优先传播", async () => {
    const root = tempRoot();
    const repo = repoOfOrigin({ type: "https", url: base });
    vi.stubGlobal("fetch", async () => {
      throw new TypeError("network down");
    });
    await expectCode(readRepository(root, repo), "REPOSITORY_UNAVAILABLE");

    const controller = new AbortController();
    const pendingUrl = `${base}/repository.json`;
    const request = observeRoute(() => new Promise<Response>(() => {}));
    stubFetch({ [pendingUrl]: request.handle });
    const pending = readRepository(root, repo, { signal: controller.signal });
    await request.started;
    controller.abort();
    await expectAbort(pending);
  });

  it("HTTPS fetch 挂起在 30s 总期限后归为 REPOSITORY_UNAVAILABLE", async () => {
    const root = tempRoot();
    const repo = repoOfOrigin({ type: "https", url: base });
    const request = observeRoute(() => new Promise<Response>(() => {}));
    stubFetch({ [`${base}/repository.json`]: request.handle });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
    const pending = readRepository(root, repo);
    const failure = errorOf(pending);
    await request.started;
    await vi.advanceTimersByTimeAsync(HTTPS_REQUEST_TIMEOUT_MS);
    expect((await failure).code).toBe("REPOSITORY_UNAVAILABLE");
  });

  it("总期限覆盖重定向与响应体并回退缓存，包文件超时也报不可用", async () => {
    const root = tempRoot();
    const repo = repoOfOrigin({ type: "https", url: base });
    const routes = baseRoutes();
    stubFetch(routes);
    const cached = await readRepository(root, repo);
    const warn = vi.fn();

    const redirect = observeRoute(() => new Promise<Response>((resolve) => {
      setTimeout(() => {
        resolve(new Response(null, {
          status: 302,
          headers: { location: `${base}/catalog/index.json` },
        }));
      }, 20_000);
    }));
    const body = observeRoute(() => new Response(new ReadableStream()));
    routes[`${base}/repository.json`] = redirect.handle;
    routes[`${base}/catalog/index.json`] = body.handle;

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
    const pending = readRepository(root, repo, { refresh: true, warn });
    await redirect.started;
    await vi.advanceTimersByTimeAsync(20_000);
    await body.started;
    await vi.advanceTimersByTimeAsync(HTTPS_REQUEST_TIMEOUT_MS - 20_000 - 1);
    await vi.advanceTimersByTimeAsync(1);
    const fallback = await pending;
    expect(fallback.entries[0]?.version).toBe("1.2.0");
    expect(fallback.fallback).toBe(true);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("刷新失败"));

    const entry = observeRoute(() => new Response(new ReadableStream()));
    routes[packageUrl("index.mjs")] = entry.handle;
    const packagePending = readPackageFile(cached, ADAPTER_ID, "index.mjs");
    const packageFailure = errorOf(packagePending);
    await entry.started;
    await vi.advanceTimersByTimeAsync(HTTPS_REQUEST_TIMEOUT_MS);
    expect((await packageFailure).code).toBe("REPOSITORY_UNAVAILABLE");
  });
});

describe("GitHub API / raw 仓库与提交锁定", () => {
  const repoName = "acme/adapters";
  const shaMain = "a".repeat(40);
  const shaV2 = "b".repeat(40);
  const apiMain = `https://api.github.com/repos/${repoName}/commits/main`;
  const apiV2 = `https://api.github.com/repos/${repoName}/commits/v2`;
  const rawBase = (sha: string) => `https://raw.githubusercontent.com/${repoName}/${sha}`;

  function rawRoutes(
    sha: string,
    version: string,
  ): Record<string, Route> {
    const routes: Record<string, Route> = {
      [`${rawBase(sha)}/repository.json`]: () => textResponse(repositoryDocument()),
      [`${rawBase(sha)}/catalog/index.json`]: () => jsonResponse([validEntry({ version })]),
    };
    for (const [name, text] of Object.entries(PACKAGE_BYTES)) {
      routes[`${rawBase(sha)}/adapters/${ADAPTER_ID}/${name}`] = () => textResponse(text);
    }
    return routes;
  }

  it("解析 ref 为单一提交，SHA 媒体类型响应与 JSON 兼容，仅 API 携带 token", async () => {
    process.env.GITHUB_TOKEN = "secret-token-value";
    const routes: Record<string, Route> = {
      ...rawRoutes(shaMain, "1.2.0"),
      ...rawRoutes(shaV2, "2.0.0"),
      [apiMain]: () => textResponse(`${shaMain}\n`),
      [apiV2]: () => jsonResponse({ sha: shaV2 }),
    };
    const calls = stubFetch(routes);
    const root = tempRoot();
    const repo = githubRepo(repoName, "main");

    const snapshot = await readRepository(root, repo);
    expect(snapshot.revision).toBe(shaMain);
    expect(snapshot.entries[0]?.version).toBe("1.2.0");
    const apiCalls = calls.filter((call) => call.url === apiMain);
    expect(apiCalls).toHaveLength(1);
    expect(apiCalls[0]?.headers.get("authorization")).toBe("Bearer secret-token-value");
    expect(apiCalls[0]?.headers.get("accept")).toBe("application/vnd.github.sha");
    const rawCalls = calls.filter((call) => call.url.startsWith("https://raw.githubusercontent.com/"));
    expect(rawCalls.some((call) => call.url.includes(`/${shaMain}/repository.json`))).toBe(true);
    expect(rawCalls.some((call) => call.url.includes(`/${shaMain}/catalog/index.json`))).toBe(true);
    expect(rawCalls.every((call) => call.headers.get("authorization") === null)).toBe(true);

    const bytes = await readPackageFile(snapshot, ADAPTER_ID, "index.mjs");
    expect(bytes.equals(Buffer.from(PACKAGE_BYTES["index.mjs"]!, "utf8"))).toBe(true);
    const latest = calls[calls.length - 1]!;
    expect(latest.url).toBe(`${rawBase(shaMain)}/adapters/${ADAPTER_ID}/index.mjs`);
    expect(latest.headers.get("authorization")).toBeNull();
  });

  it("不同 ref 的缓存隔离，刷新失败回退且保留锁定提交", async () => {
    const routes: Record<string, Route> = {
      ...rawRoutes(shaMain, "1.2.0"),
      ...rawRoutes(shaV2, "2.0.0"),
      [apiMain]: () => jsonResponse({ sha: shaMain }),
      [apiV2]: () => jsonResponse({ sha: shaV2 }),
    };
    const calls = stubFetch(routes);
    const root = tempRoot();
    const main = githubRepo(repoName, "main");
    const v2 = githubRepo(repoName, "v2");

    const first = await readRepository(root, main);
    const second = await readRepository(root, v2);
    expect(first.revision).toBe(shaMain);
    expect(second.revision).toBe(shaV2);
    expect(second.entries[0]?.version).toBe("2.0.0");
    expect(cacheFilesOf(root)).toHaveLength(2);

    const beforeCached = calls.length;
    expect((await readRepository(root, main)).revision).toBe(shaMain);
    expect(calls.length).toBe(beforeCached);

    routes[`${rawBase(shaMain)}/repository.json`] = () => new Response("boom", { status: 500 });
    const warn = vi.fn();
    const fallback = await readRepository(root, main, { refresh: true, warn });
    expect(fallback.revision).toBe(shaMain);
    expect(fallback.entries[0]?.version).toBe("1.2.0");
    expect(fallback.fallback).toBe(true);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("GitHub 解析失败不回显 token，缺 revision 的包读取被拒绝", async () => {
    process.env.GITHUB_TOKEN = "very-secret-token";
    const routes: Record<string, Route> = {
      [`https://api.github.com/repos/${repoName}/commits/main`]: () => new Response("denied", { status: 500 }),
    };
    stubFetch(routes);
    const root = tempRoot();
    const error = await errorOf(readRepository(root, githubRepo(repoName, "main")));
    expect(error.code).toBe("REPOSITORY_UNAVAILABLE");
    expect(error.message).not.toContain("very-secret-token");

    const snapshot = {
      repository: githubRepo(repoName, "main"),
      entries: [validEntry()],
    };
    await expectCode(readPackageFile(snapshot, ADAPTER_ID, "adapter.json"), "ADAPTER_INTEGRITY_FAILED");
  });
});
