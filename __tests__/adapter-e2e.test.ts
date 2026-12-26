import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createAdapterE2eWorkspace,
  installedExtensionFiles,
  parseJsonOutput,
  readInstallationReceipt,
  runCliPython,
  sha256Bytes,
  startHttpHost,
  startStdioHost,
  writeInvalidRepositoriesConfig,
  type AdapterE2eWorkspace,
  type AdapterKind,
} from "./helpers/adapter-e2e.js";

const PY_PRELUDE = `
import hashlib
import json
import os
import pathlib
from asg import discover, fetch, install, publish, resolve, search

def require_ok(condition, label, value=None):
    if not condition:
        raise AssertionError(f"{label}: {value!r}")

def expect_code(label, action, expected):
    try:
        action()
    except RuntimeError as exc:
        code = getattr(exc, "code", None)
        require_ok(code == expected, label, (expected, code, str(exc)))
        return
    raise AssertionError(f"{label}: expected {expected}")

def find_record(records, fields):
    for record in records:
        if all(record.get(key) == value for key, value in fields.items()):
            return record
    return None

def repo_record(ident, tool="search"):
    records = discover(ident["adapterId"], tool=tool, match="exact", repository="local")
    record = find_record(records, {"adapterId": ident["adapterId"], "tool": tool})
    require_ok(record is not None, f"{ident['adapterId']} repository {tool} record", records)
    return records, record

def assert_repo_record(ident, record):
    for key in ("repository", "adapterId", "version", "packageSha256", "verification",
                "requires", "installed", "loaded", "available", "tool", "sourceId",
                "displayName", "capability"):
        require_ok(key in record, f"{ident['adapterId']} repository field {key}", record)
    require_ok(record["repository"] == "local", "repository name", record)
    require_ok(record["version"] == "1.0.0", "repository version", record)
    require_ok(record["packageSha256"] == ident["packageSha256"], "repository sha", record)
    require_ok(record["verification"] == "passed", "repository verification", record)
    require_ok(record["requires"] == {"commands": [], "credentials": []}, "repository requires", record)
    require_ok(record["installed"] is False and record["loaded"] is False and record["available"] is False,
               "pre-install flags", record)
    require_ok(record["sourceId"] == ident["engineId"], "repository sourceId", record)
    require_ok(record["capability"]["category"] == "general", "repository category", record)

def assert_repo_object(ident):
    _, record = repo_record(ident, "object")
    alias = ident["objectAlias"]
    matches = discover(alias, match="exact", repository="local")
    require_ok(matches["results"] == [record] and record["capability"]["aliases"] == [alias], "repository object alias", matches)
    require_ok(record["sourceId"] == ident["adapterId"], "repository object sourceId", record)
    require_ok(record["capability"]["type"] == ident["objectType"], "repository object type", record)
    require_ok(record["installed"] is False and record["available"] is False, "repository object flags", record)
    return matches[0]

def assert_local_absent(ident):
    records = discover(ident["engineId"], tool="search", match="exact", repository=False)
    require_ok(all("repository" not in item and "adapterId" not in item for item in records),
               "local fields", records)
    require_ok(find_record(records, {"sourceId": ident["engineId"]}) is None, "search visible early", records)
    require_ok(find_record(records, {"sourceId": ident["adapterId"]}) is None, "object visible early", records)

def install_new(ident, record):
    ack = install(record)
    require_ok(ack["id"] == ident["adapterId"] and ack["repository"] == "local" and ack["version"] == "1.0.0",
               "ack identity", ack)
    require_ok(ack["packageSha256"] == ident["packageSha256"] and ack["changed"] is True, "ack sha", ack)
    require_ok(ack["installed"] is True and ack["loaded"] is True and ack["availability"] == "full", "ack flags", ack)
    require_ok("available" not in ack, "ack has no legacy available", ack)
    require_ok(not ack.get("missing"), "ack missing", ack)
    return ack

def assert_reused(ack, ident, expected_changed):
    require_ok(ack["id"] == ident["adapterId"] and ack["repository"] == "local" and ack["version"] == "1.0.0",
               "reuse identity", ack)
    require_ok(ack["packageSha256"] == ident["packageSha256"] and ack["changed"] == expected_changed,
               "reuse sha/changed", ack)
    require_ok(ack["installed"] is True and ack["loaded"] is True and ack["availability"] == "full", "reuse flags", ack)
    require_ok("available" not in ack, "reuse has no legacy available", ack)

def local_records(ident):
    records = discover(ident["engineId"], tool="search", match="exact")
    rec = find_record(records, {"sourceId": ident["engineId"], "tool": "search"})
    require_ok(rec is not None and rec["available"] is True, "local search visibility", records)
    require_ok("repository" not in rec and "adapterId" not in rec, "local search fields", rec)
    search_alias = ident["adapterId"] + "-query-alias"
    require_ok(discover(search_alias, tool="search", match="exact")["results"] == [rec], "local search alias", rec)
    objects = discover(ident["objectType"], tool="object", match="exact")
    obj = find_record(objects, {"sourceId": ident["adapterId"], "tool": "object"})
    require_ok(obj is not None, "local object visibility", objects)
    alias = ident["objectAlias"]
    require_ok(discover(alias, tool="object", match="exact")["results"] == [obj] and obj["capability"]["aliases"] == [alias],
               "local object alias", obj)
    return rec

def installed_repo_record(ident):
    records, record = repo_record(ident, "search")
    require_ok(record["installed"] is True and record["loaded"] is True and record["available"] is True,
               "installed repository flags", record)
    objects = discover(ident["objectAlias"], tool="object", match="exact", repository="local")
    require_ok(len(objects) == 1 and objects[0]["available"] is True, "installed repository object alias", objects)
    return record

def search_object(ident, engine_record, query):
    hits = search(query, engines=[engine_record], categories=[engine_record], limit=2)
    require_ok(isinstance(hits, dict), "hits mapping", hits)
    require_ok(isinstance(hits.get("search_id"), str) and hits["search_id"], "hits search_id", hits)
    require_ok(hits.get("page") == 1 and hits.get("page_size") == 2, "hits page metadata", hits)
    require_ok(hits.get("total_pages") == 1 and hits.get("total") == 2, "hits totals", hits)
    require_ok(isinstance(hits.get("results"), list) and len(hits["results"]) == 2, "hits results", hits)
    require_ok(len(hits) == 2 and hits[0] == hits["results"][0], "hits indexing", hits)
    hit = hits[0]
    require_ok(hit["ref"].startswith(ident["adapterId"] + "@note="), "hit ref", hit)
    require_ok(ident["marker"] in hit.get("text", ""), "hit text", hit)
    obj = resolve(hit["ref"])
    require_ok(obj["ok"] is True and obj["ref"] == hit["ref"] and obj["type"] == ident["objectType"],
               "object", obj)
    require_ok(obj["data"]["marker"] == ident["marker"], "object marker", obj)
    require_ok("related" in obj.get("links", {}), "object links", obj)
    related = fetch(obj["links"]["related"]["ref"])
    require_ok(related["ok"] is True and related["type"] == ident["objectType"], "related", related)
    require_ok(related["data"]["marker"] == ident["marker"] and related["data"]["id"] != obj["data"]["id"],
               "related data", related)
    saved = fetch(hit["ref"])
    require_ok(saved["ok"] is True and saved["data"]["marker"] == ident["marker"], "fetch resolve", saved)
    return hit, obj, related

def publish_summary(ident, hit, obj, related, file_name):
    path = pathlib.Path(file_name)
    path.write_text("\\n".join([hit["ref"], obj["data"]["title"], related["data"]["title"], obj["data"]["marker"]]) + "\\n", encoding="utf-8")
    published = publish(path)
    expected = "file@" + hashlib.sha256(path.read_bytes()).hexdigest()
    require_ok(published.get("ref") == expected, "publish ref", published)
    file_obj = resolve(published)
    require_ok(file_obj.get("ok") is True and file_obj.get("ref") == expected, "published file resolve", file_obj)
    return published["ref"]
`;

interface StageResult {
  stage?: string;
  pid?: number;
  published?: string;
  marker?: string;
  alpha_marker?: string;
  beta_marker?: string;
  alpha_ref?: string;
  beta_ref?: string;
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function parseJsonLines(text: string): StageResult[] {
  return text
    .trim()
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as StageResult);
}

function addWorkspace(workspace: AdapterE2eWorkspace): AdapterE2eWorkspace {
  cleanups.push(() => workspace.cleanup());
  return workspace;
}

function identityLiteral(ws: AdapterE2eWorkspace, kind: AdapterKind): string {
  const pkg = ws.packages[kind];
  return `${kind.toUpperCase()}_ID = ${JSON.stringify({
    adapterId: pkg.id,
    packageSha256: pkg.packageSha256,
    marker: pkg.marker,
    engineId: pkg.engineId,
    objectType: pkg.objectType,
    objectAlias: `${kind}手记`,
  })}`;
}

function script(...parts: string[]): string {
  return `${PY_PRELUDE}\n${parts.join("\n")}\n`;
}

function alphaWorkflowBody(ws: AdapterE2eWorkspace, fileName: string): string {
  return `${identityLiteral(ws, "alpha")}
_, alpha_rec = repo_record(ALPHA_ID, "search")
assert_repo_record(ALPHA_ID, alpha_rec)
alpha_obj = assert_repo_object(ALPHA_ID)
assert_local_absent(ALPHA_ID)
install_new(ALPHA_ID, alpha_obj)
assert_reused(install("local:alpha-e2e"), ALPHA_ID, False)
local_records(ALPHA_ID)
installed_repo_record(ALPHA_ID)
hit, obj, related = search_object(ALPHA_ID, alpha_rec, "alpha-query")
published = publish_summary(ALPHA_ID, hit, obj, related, ${JSON.stringify(fileName)})
print(json.dumps({"stage": "alpha", "pid": os.getpid(), "published": published, "alpha_ref": hit["ref"], "marker": obj["data"]["marker"]}))`;
}

function betaWorkflowBody(ws: AdapterE2eWorkspace): string {
  return `${identityLiteral(ws, "alpha")}
${identityLiteral(ws, "beta")}
_, beta_rec = repo_record(BETA_ID, "search")
assert_repo_record(BETA_ID, beta_rec)
install_new(BETA_ID, beta_rec)
beta_hit, beta_obj, _ = search_object(BETA_ID, beta_rec, "beta-query")
alpha_local = local_records(ALPHA_ID)
_, alpha_obj, _ = search_object(ALPHA_ID, alpha_local, "alpha-after-beta")
print(json.dumps({"stage": "beta", "pid": os.getpid(), "beta_ref": beta_hit["ref"], "beta_marker": beta_obj["data"]["marker"], "alpha_marker": alpha_obj["data"]["marker"]}))`;
}

function crossAlphaBody(ws: AdapterE2eWorkspace): string {
  return `${identityLiteral(ws, "alpha")}
installed_repo_record(ALPHA_ID)
alpha_local = local_records(ALPHA_ID)
_, alpha_obj, _ = search_object(ALPHA_ID, alpha_local, "alpha-cross-script")
print(json.dumps({"stage": "cross_alpha", "pid": os.getpid(), "marker": alpha_obj["data"]["marker"]}))`;
}

function offlineReuseBody(ws: AdapterE2eWorkspace): string {
  return `${identityLiteral(ws, "alpha")}
assert_reused(install("local:alpha-e2e"), ALPHA_ID, False)
alpha_local = local_records(ALPHA_ID)
hit, obj, related = search_object(ALPHA_ID, alpha_local, "offline-reuse")
published = publish_summary(ALPHA_ID, hit, obj, related, "offline-result.txt")
print(json.dumps({"stage": "offline", "pid": os.getpid(), "published": published, "marker": obj["data"]["marker"]}))`;
}

function errorCodesBody(): string {
  return `expect_code("missing config repo", lambda: discover("alpha-e2e", tool="search", match="exact", repository="unknown"), "REPOSITORY_NOT_FOUND")
expect_code("disabled repo", lambda: discover("alpha-e2e", tool="search", match="exact", repository="disabled"), "REPOSITORY_NOT_FOUND")
expect_code("missing repo dir", lambda: discover("alpha-e2e", tool="search", match="exact", repository="missing"), "REPOSITORY_UNAVAILABLE")
expect_code("unknown adapter", lambda: install("local:no-such-adapter"), "ADAPTER_NOT_FOUND")
repo_beta = discover("beta-e2e", tool="search", match="exact", repository="local")
require_ok(find_record(repo_beta, {"adapterId": "beta-e2e", "tool": "search"}) is not None, "beta record for stale", repo_beta)
bad = {"repository": "local", "adapterId": "beta-e2e", "packageSha256": "0" * 64}
expect_code("stale snapshot", lambda: install(bad), "ADAPTER_SNAPSHOT_CHANGED")
print(json.dumps({"stage": "errors", "pid": os.getpid()}))`;
}

function invalidSchemaBody(): string {
  return `expect_code("invalid repositories schema", lambda: discover("alpha-e2e", tool="search", match="exact", repository="local"), "REPOSITORY_INVALID")
print(json.dumps({"stage": "invalid-schema", "pid": os.getpid()}))`;
}

function expectSuccess(
  result: { status: number | null; stdout: string; stderr: string },
): void {
  expect(result.status, result.stderr).toBe(0);
}

function expectPublishedFile(ref: string | undefined, file: string): void {
  expect(ref).toBe(`file@${sha256Bytes(readFileSync(file))}`);
}

function callQueries(calls: Array<{ arguments: Record<string, unknown> }>): string[] {
  return calls.map((call) => String(call.arguments.q ?? ""));
}

function expectIsolatedUpstreamCalls(ws: AdapterE2eWorkspace): void {
  const alphaQueries = callQueries(ws.upstream.alpha.calls);
  const betaQueries = callQueries(ws.upstream.beta.calls);
  expect(alphaQueries).toEqual(expect.arrayContaining(["alpha-query", "detail:alpha-1", "detail:alpha-2", "alpha-after-beta"]));
  expect(alphaQueries.some((query) => query.startsWith("beta"))).toBe(false);
  expect(alphaQueries.some((query) => query.startsWith("detail:beta"))).toBe(false);
  expect(betaQueries).toEqual(expect.arrayContaining(["beta-query", "detail:beta-1", "detail:beta-2"]));
  expect(betaQueries.some((query) => query.startsWith("alpha"))).toBe(false);
  expect(betaQueries.some((query) => query.startsWith("detail:alpha"))).toBe(false);
}

function expectInstalledAudit(ws: AdapterE2eWorkspace, kind: AdapterKind): void {
  const adapterId = ws.packages[kind].id;
  expect(installedExtensionFiles(ws.root, adapterId).sort()).toEqual(
    [".installation.json", "adapter.json", "asg-extension.json", "gateway.yaml", "index.mjs"].sort(),
  );
  const receipt = readInstallationReceipt(ws.root, adapterId);
  expect(Object.keys(receipt).sort()).toEqual(
    ["schemaVersion", "id", "repository", "version", "origin", "revision", "packageSha256", "installedAt"].sort(),
  );
  expect(receipt).toMatchObject({
    schemaVersion: 1,
    id: adapterId,
    repository: "local",
    version: "1.0.0",
    origin: { type: "local", path: ws.repoDir },
    revision: ws.packages[kind].packageSha256,
    packageSha256: ws.packages[kind].packageSha256,
  });
  expect(String(receipt.installedAt)).toMatch(/Z$/);
}

describe("Adapter V1 离线端到端 CLI", () => {
  it("单脚本 discover→install→search→resolve/fetch→publish，并动态安装同名私有来源第二包", { timeout: 120_000 }, async () => {
    const ws = addWorkspace(await createAdapterE2eWorkspace());
    const result = await runCliPython(
      ws.root,
      ws.work,
      script(alphaWorkflowBody(ws, "alpha-result.csv"), betaWorkflowBody(ws)),
    );
    expectSuccess(result);
    const lines = parseJsonLines(result.stdout);
    expect(lines.map((line) => line.stage)).toEqual(["alpha", "beta"]);
    expect(lines[0]!.pid).toBe(lines[1]!.pid);
    expect(lines[0]!.marker).toBe("alpha-fixture");
    expect(lines[1]!.beta_marker).toBe("beta-fixture");
    expect(lines[1]!.alpha_marker).toBe("alpha-fixture");
    expectPublishedFile(lines[0]!.published, join(ws.work, "alpha-result.csv"));
    expectIsolatedUpstreamCalls(ws);
    expectInstalledAudit(ws, "alpha");
    expectInstalledAudit(ws, "beta");
  });

  it("新 CLI 宿主在仓库文件缺失时离线复用已安装包并完成本地调用与发布", { timeout: 120_000 }, async () => {
    const ws = addWorkspace(await createAdapterE2eWorkspace());
    const first = await runCliPython(ws.root, ws.work, script(alphaWorkflowBody(ws, "alpha-result.csv")));
    expectSuccess(first);
    expect(parseJsonLines(first.stdout)[0]?.marker).toBe("alpha-fixture");
    rmSync(join(ws.repoDir, "repository.json"), { force: true });
    rmSync(join(ws.repoDir, "catalog"), { recursive: true, force: true });

    const second = await runCliPython(ws.root, ws.work, script(offlineReuseBody(ws)));
    expectSuccess(second);
    const line = parseJsonLines(second.stdout)[0]!;
    expect(line.stage).toBe("offline");
    expect(line.marker).toBe("alpha-fixture");
    expectPublishedFile(line.published, join(ws.work, "offline-result.txt"));
    expect(callQueries(ws.upstream.alpha.calls)).toEqual(expect.arrayContaining(["alpha-query", "offline-reuse"]));
    expect(ws.upstream.beta.calls).toHaveLength(0);
  });

  it("稳定错误码：未配置/禁用仓库、仓库不可用、未知适配器、摘要变化与声明 schema 非法", { timeout: 120_000 }, async () => {
    const ws = addWorkspace(await createAdapterE2eWorkspace());
    const errors = await runCliPython(ws.root, ws.work, script(errorCodesBody()));
    expectSuccess(errors);
    expect(parseJsonLines(errors.stdout)[0]?.stage).toBe("errors");
    expect(ws.upstream.alpha.calls).toHaveLength(0);
    expect(ws.upstream.beta.calls).toHaveLength(0);

    writeInvalidRepositoriesConfig(ws.root, ws.repoDir);
    const invalid = await runCliPython(ws.root, ws.work, script(invalidSchemaBody()));
    expectSuccess(invalid);
    expect(parseJsonLines(invalid.stdout)[0]?.stage).toBe("invalid-schema");
  });
});

describe("Adapter V1 离线端到端 stdio MCP", () => {
  it("同一长期宿主跨脚本共享已加载扩展，并在同一脚本动态安装同名私有来源第二包", { timeout: 120_000 }, async () => {
    const ws = addWorkspace(await createAdapterE2eWorkspace());
    const host = await startStdioHost(ws.root, ws.work);
    cleanups.push(() => host.close());
    try {
      const first = await host.callPython(script(alphaWorkflowBody(ws, "stdio-alpha.csv")));
      expect(first.isError, first.text).toBe(false);
      const firstLine = parseJsonOutput<StageResult>(first.stdout);
      expect(firstLine.stage).toBe("alpha");
      expect(firstLine.marker).toBe("alpha-fixture");
      expect(firstLine.published).toMatch(/^file@[0-9a-f]{64}$/);

      const second = await host.callPython(script(crossAlphaBody(ws), betaWorkflowBody(ws)));
      expect(second.isError, second.text).toBe(false);
      const lines = parseJsonLines(second.stdout);
      expect(lines.map((line) => line.stage)).toEqual(["cross_alpha", "beta"]);
      expect(lines[0]!.pid).not.toBe(firstLine.pid);
      expect(lines[0]!.pid).toBe(lines[1]!.pid);
      expect(lines[0]!.marker).toBe("alpha-fixture");
      expect(lines[1]!.beta_marker).toBe("beta-fixture");
      expect(lines[1]!.alpha_marker).toBe("alpha-fixture");
      expectIsolatedUpstreamCalls(ws);
      expectInstalledAudit(ws, "alpha");
      expectInstalledAudit(ws, "beta");
    } finally {
      await host.close();
    }
  });
});

describe("Adapter V1 离线端到端 HTTP MCP", () => {
  it("同一 HTTP 宿主跨脚本可见并共享已加载扩展，动态新增第二包后 MCP 能力目录同步可见", { timeout: 120_000 }, async () => {
    const ws = addWorkspace(await createAdapterE2eWorkspace());
    const host = await startHttpHost(ws.root, ws.work);
    cleanups.push(() => host.close());
    try {
      const first = await host.callPython(script(alphaWorkflowBody(ws, "http-alpha.csv")));
      expect(first.isError, first.text).toBe(false);
      const firstLine = parseJsonOutput<StageResult>(first.stdout);
      expect(firstLine.stage).toBe("alpha");
      expect(firstLine.marker).toBe("alpha-fixture");
      expect(firstLine.published).toMatch(/^file@[0-9a-f]{64}$/);

      const alphaCaps = await host.client.callTool({
        name: "search_capabilities",
        arguments: { query: ws.packages.alpha.engineId, tool: "search", match: "exact", limit: 20 },
      });
      expect(alphaCaps.isError).not.toBe(true);
      expect(JSON.stringify(alphaCaps.structuredContent)).toContain(ws.packages.alpha.engineId);

      const byAlias = await host.client.callTool({
        name: "search_capabilities",
        arguments: { query: "alpha手记", tool: "object", match: "exact" },
      });
      expect(byAlias.structuredContent).toMatchObject({
        total: 1,
        results: [{
          sourceId: ws.packages.alpha.id,
          capability: { type: ws.packages.alpha.objectType, aliases: ["alpha手记"] },
        }],
      });

      const second = await host.callPython(script(crossAlphaBody(ws), betaWorkflowBody(ws)));
      expect(second.isError, second.text).toBe(false);
      const lines = parseJsonLines(second.stdout);
      expect(lines.map((line) => line.stage)).toEqual(["cross_alpha", "beta"]);
      expect(lines[0]!.pid).not.toBe(firstLine.pid);
      expect(lines[0]!.pid).toBe(lines[1]!.pid);
      expect(lines[0]!.marker).toBe("alpha-fixture");
      expect(lines[1]!.beta_marker).toBe("beta-fixture");
      expect(lines[1]!.alpha_marker).toBe("alpha-fixture");

      const betaCaps = await host.client.callTool({
        name: "search_capabilities",
        arguments: { query: ws.packages.beta.engineId, tool: "search", match: "exact", limit: 20 },
      });
      expect(betaCaps.isError).not.toBe(true);
      expect(JSON.stringify(betaCaps.structuredContent)).toContain(ws.packages.beta.engineId);
      expectIsolatedUpstreamCalls(ws);
      expectInstalledAudit(ws, "alpha");
      expectInstalledAudit(ws, "beta");
    } finally {
      await host.close();
    }
  });
});

describe("Adapter V1 仓库分页端到端", () => {
  it("真实 CLI discover 分页可无遗漏无重复枚举 54 项多能力仓库记录并明确末页/越界", { timeout: 120_000 }, async () => {
    const ws = addWorkspace(await createAdapterE2eWorkspace());
    const indexPath = join(ws.repoDir, "catalog", "index.json");
    const existing = JSON.parse(readFileSync(indexPath, "utf8")) as Array<Record<string, unknown>>;
    const bulk = Array.from({ length: 18 }, (_, index) => {
      const suffix = String(index + 1).padStart(2, "0");
      const adapterId = `bulk-e2e-${suffix}`;
      return {
        adapterId,
        platforms: ["e2e"],
        domain: "bulk",
        objects: [`bulk_note_${suffix}`],
        status: "passed",
        version: "1.0.0",
        name: `Bulk E2E Adapter ${suffix}`,
        description: `bulk-e2e 仓库分页 ${suffix}`,
        aliases: ["bulk-e2e-shared"],
        gatewayMin: "0.6.2",
        packageSha256: `${suffix}${"c".repeat(62)}`,
        requires: { commands: [], credentials: [] },
        capabilities: [
          {
            tool: "search",
            sourceId: `gateway.search:bulk_e2e_${suffix}`,
            capability: {
              category: `bulk_cat_${suffix}`,
              requiresQuery: true,
              description: `bulk-e2e 搜索 ${suffix}`,
              aliases: ["bulk-e2e-shared"],
              examples: [`bulk-e2e 示例 ${suffix}`],
            },
          },
          {
            tool: "fetch",
            sourceId: adapterId,
            capability: {
              name: `bulk_page_${suffix}`,
              description: `bulk-e2e 抓取 ${suffix}`,
            },
          },
          {
            tool: "object",
            sourceId: adapterId,
            capability: {
              type: `bulk_note_${suffix}`,
              searchable: true,
              description: `bulk-e2e 对象 ${suffix}`,
            },
          },
        ],
      };
    });
    writeFileSync(indexPath, JSON.stringify([...existing, ...bulk]), "utf8");

    const result = await runCliPython(
      ws.root,
      ws.work,
      [
        "import json",
        "from asg import discover",
        "rows = discover(repository='local', limit=50)",
        "assert rows['page'] == 1 and rows['page_size'] == 50, rows",
        "assert rows['total'] == 58 and rows['total_pages'] == 2, rows",
        "assert len(rows) == 50 and rows[0] == rows['results'][0], rows",
        "items = list(discover(repository='local', limit=50))",
        "def key(r):",
        "    c = r['capability']",
        "    cap = c.get('category', c.get('name', c.get('type')))",
        "    return (r['repository'], r['adapterId'], r['tool'], r['sourceId'], cap)",
        "keys = {key(r) for r in items}",
        "assert len(items) == 58 and len(keys) == 58, (len(items), len(keys))",
        "bulk_items = [r for r in items if r['adapterId'].startswith('bulk-e2e-')]",
        "by_adapter = {}",
        "for r in bulk_items:",
        "    by_adapter.setdefault(r['adapterId'], set()).add(r['tool'])",
        "assert len(by_adapter) == 18 and all(v == {'search', 'fetch', 'object'} for v in by_adapter.values())",
        "filtered = discover('bulk-e2e-07', repository='local', match='exact', limit=50)",
        "assert filtered['total'] == 3 and len(filtered) == 3, filtered",
        "p1 = discover('bulk-e2e-07', repository='local', match='exact', limit=2, page=1)",
        "p2 = discover('bulk-e2e-07', repository='local', match='exact', limit=2, page=2)",
        "assert len(p1) == 2 and len(p2) == 1, (p1, p2)",
        "last = list(discover(repository='local', limit=50, page=2))",
        "assert len(last) == 8, len(last)",
        "try:",
        "    discover(repository='local', limit=50, page=3)",
        "except RuntimeError as exc:",
        "    assert exc.code == 'CAPABILITY_PAGE_OUT_OF_RANGE', getattr(exc, 'code', None)",
        "    assert '页码 3 超出' in str(exc), str(exc)",
        "else:",
        "    raise AssertionError('越界未报错')",
        "print(json.dumps({'stage': 'bulk-pages', 'total': len(items)}))",
      ].join("\n"),
    );
    expectSuccess(result);
    expect(parseJsonLines(result.stdout)[0]).toEqual({ stage: "bulk-pages", total: 58 });
    expect(ws.upstream.alpha.calls).toHaveLength(0);
    expect(ws.upstream.beta.calls).toHaveLength(0);
  });

  it("真实 CLI group_by=adapter 五项能力仅一条，匹配一项保留全部且聚合记录可直接 install", { timeout: 120_000 }, async () => {
    const ws = addWorkspace(await createAdapterE2eWorkspace());
    const indexPath = join(ws.repoDir, "catalog", "index.json");
    const entries = JSON.parse(readFileSync(indexPath, "utf8")) as Array<Record<string, unknown>>;
    const alphaId = ws.packages.alpha.id;
    const alpha = entries.find((entry) => entry.adapterId === alphaId)!;
    const originalCaps = alpha.capabilities as Array<Record<string, unknown>>;
    const searchCap = originalCaps.find((item) => item.tool === "search")!;
    const baseCapability = searchCap.capability as Record<string, unknown>;
    alpha.capabilities = [
      ...originalCaps,
      ...Array.from({ length: 3 }, (_, index) => ({
        tool: "search",
        sourceId: searchCap.sourceId,
        capability: {
          category: `alpha_extra_${index + 1}`,
          requiresQuery: true,
          description: `alpha 扩展能力 ${index + 1}`,
        },
      })),
    ];
    expect((alpha.capabilities as unknown[]).length).toBe(5);
    expect(baseCapability.category).toBe("general");
    writeFileSync(indexPath, JSON.stringify(entries), "utf8");

    const result = await runCliPython(
      ws.root,
      ws.work,
      [
        "import json",
        "from asg import discover, install",
        `ALPHA = ${JSON.stringify(alphaId)}`,
        `BETA = ${JSON.stringify(ws.packages.beta.id)}`,
        `SHA = ${JSON.stringify(ws.packages.alpha.packageSha256)}`,
        "rows = discover(repository='local', group_by='adapter', limit=50)",
        "assert rows['page'] == 1 and rows['total'] == 2 and rows['total_pages'] == 1, rows",
        "assert len(rows) == 2, rows",
        "alpha = next(r for r in rows if r['adapterId'] == ALPHA)",
        "beta = next(r for r in rows if r['adapterId'] == BETA)",
        "assert len(alpha['capabilities']) == 5, alpha",
        "assert len(beta['capabilities']) == 2, beta",
        "assert alpha['repository'] == 'local' and alpha['version'] == '1.0.0', alpha",
        "assert alpha['packageSha256'] == SHA and alpha['verification'] == 'passed', alpha",
        "matched = discover('alpha_extra_2', repository='local', match='exact', tool='search', group_by='adapter', limit=50)",
        "assert matched['total'] == 1 and len(matched['results'][0]['capabilities']) == 5, matched",
        "ack = install(alpha)",
        "assert ack['id'] == ALPHA and ack['version'] == '1.0.0' and ack['packageSha256'] == SHA, ack",
        "assert ack['installed'] is True and ack['loaded'] is True, ack",
        "print(json.dumps({'stage': 'grouped-install', 'caps': len(alpha['capabilities'])}, ensure_ascii=False))",
      ].join("\n"),
    );
    expectSuccess(result);
    expect(JSON.parse(result.stdout.trim())).toEqual({ stage: "grouped-install", caps: 5 });
    expectInstalledAudit(ws, "alpha");
    expect(ws.upstream.alpha.calls).toHaveLength(0);
    expect(ws.upstream.beta.calls).toHaveLength(0);
  });

});
