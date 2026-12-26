import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, "..", "..");
const TSX_CLI = join(REPO, "node_modules", "tsx", "dist", "cli.mjs");
const CLI_ENTRY = join(REPO, "src", "cli", "asg.ts");

const FIXTURE_ID = "py-fixture";
const FIXTURE_SOURCE_ID = "gateway.search:pyfixture";
const FIXTURE_REF = "py-fixture@item=42";

const FIXTURE_PLUGIN_SOURCE = [
  "export const engine = {",
  "  id: 'gateway.search:pyfixture',",
  "  group: 'gateway.search',",
  "  name: 'pyfixture',",
  "  kind: 'gateway',",
  "  displayName: 'Python 验收源',",
  "  description: '用于 asg python 本地验收的搜索源',",
  "  capabilities: () => [{ category: 'general', requiresQuery: true, description: '本地验收搜索' }],",
  "  available: () => true,",
  "  enabled: (ctx) => ctx.pluginConfig?.enabled !== false,",
  "  runtime: {",
  "    kind: 'search',",
  "    search: async (query, options, ctx) => {",
  "      const label = ctx.pluginConfig?.label ?? 'missing';",
  "      return {",
  "        ok: true,",
  "        latencyMs: 1,",
  "        results: [{",
  "          ref: 'py-fixture@item=42',",
  "          text: 'fixture:' + query + ':' + label,",
  "          score: 0.99,",
  "        }],",
  "        display: { items: [{ title: 'Fixture', content: query, engines: ['pyfixture'] }] },",
  "      };",
  "    },",
  "  },",
  "};",
  "",
  "export const resolve = async (address, options, ctx) => ({",
  "  type: 'pyfixture.item',",
  "  data: {",
  "    address,",
  "    label: ctx.pluginConfig?.label ?? 'missing',",
  "    hasSignal: typeof options.signal?.aborted === 'boolean',",
  "  },",
  "  version: 'v1',",
  "});",
  "",
].join("\n");

const dirs: string[] = [];

function probePython3(command: string): boolean {
  const probe = spawnSync(command, ["-c", "import sys; print(sys.version_info[0])"], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 10_000,
  });
  return probe.status === 0 && probe.stdout.trim() === "3";
}

function detectPython(): string {
  const candidates = process.platform === "win32" ? ["python", "python3"] : ["python3", "python"];
  for (const candidate of candidates) {
    if (probePython3(candidate)) return candidate;
  }
  throw new Error(`未找到 Python 3（已探测：${candidates.join(" / ")}）`);
}

const PYTHON = detectPython();

function makeDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function runAsg(options: {
  args: string[];
  cwd: string;
  root: string;
  input?: string;
  json?: boolean;
}): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(
    process.execPath,
    [
      TSX_CLI,
      CLI_ENTRY,
      "--root",
      options.root,
      ...(options.json ? ["--json"] : []),
      "python",
      ...options.args,
    ],
    {
      cwd: options.cwd,
      input: options.input,
      env: { ...process.env, ASG_PYTHON: PYTHON },
      encoding: "utf8",
      timeout: 20_000,
      windowsHide: true,
    },
  );
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

interface Workspace {
  parent: string;
  root: string;
  work: string;
}

function writeFixturePlugin(root: string): void {
  const pluginDir = join(root, "data", "extensions", FIXTURE_ID);
  mkdirSync(pluginDir, { recursive: true });
  writeFileSync(
    join(pluginDir, "asg-extension.json"),
    JSON.stringify(
      {
        id: FIXTURE_ID,
        name: "Python Fixture",
        version: "1.0.0",
        api_version: 2,
        description: "asg python CLI 验收插件",
        provides: ["search"],
        entry: "index.mjs",
        search_engines: [
          {
            id: FIXTURE_SOURCE_ID,
            name: "Python 验收源",
            description: "用于 asg python 本地验收的搜索源",
          },
        ],
        objects: [
          {
            type: "pyfixture.item",
            description: "验收对象",
            schema: {
              type: "object",
              properties: { address: { type: "string" } },
            },
          },
        ],
        config_schema: {
          type: "object",
          properties: {
            enabled: { type: "boolean", default: true },
            label: { type: "string", default: "default-label" },
          },
        },
      },
      null,
      2,
    ),
    "utf8",
  );
  writeFileSync(join(pluginDir, "index.mjs"), FIXTURE_PLUGIN_SOURCE, "utf8");
}

const BULK_PLUGIN_ID = "bulk-cli-pages";
const BULK_SOURCE_ID = "gateway.search:bulkcli";

function writeBulkPlugin(root: string): void {
  const pluginDir = join(root, "data", "extensions", BULK_PLUGIN_ID);
  mkdirSync(pluginDir, { recursive: true });
  writeFileSync(
    join(pluginDir, "asg-extension.json"),
    JSON.stringify(
      {
        id: BULK_PLUGIN_ID,
        name: "Bulk CLI Pages",
        version: "1.0.0",
        api_version: 2,
        description: "bulk-cli 分页验收插件",
        provides: ["search"],
        entry: "index.mjs",
        search_engines: [
          {
            id: BULK_SOURCE_ID,
            name: "批量分页验收源",
            description: "bulk-cli 分页验收源的本地说明",
          },
        ],
      },
      null,
      2,
    ),
    "utf8",
  );
  writeFileSync(
    join(pluginDir, "index.mjs"),
    [
      "export const engine = {",
      `  id: ${JSON.stringify(BULK_SOURCE_ID)},`,
      "  group: 'gateway.search',",
      "  name: 'bulkcli',",
      "  kind: 'gateway',",
      "  displayName: '批量分页验收源',",
      "  description: 'bulk-cli 分页验收源的本地说明',",
      "  capabilities: () => Array.from({ length: 54 }, (_, index) => {",
      "    const suffix = String(index + 1).padStart(2, '0');",
      "    return {",
      "      category: 'bulk_' + suffix,",
      "      own: true,",
      "      requiresQuery: true,",
      "      description: 'bulk-cli 能力 ' + suffix,",
      "      examples: ['bulk-cli 示例 ' + suffix],",
      "    };",
      "  }),",
      "  available: () => true,",
      "  enabled: () => true,",
      "  runtime: { kind: 'search', async search() { throw new Error('BULK_CLI_SHOULD_NOT_BE_CALLED'); } },",
      "};",
      "",
    ].join("\n"),
    "utf8",
  );
}

function writeRealConfig(root: string): void {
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
      "extensions:",
      `  ${FIXTURE_ID}:`,
      "    config:",
      "      enabled: true",
      '      label: "from-config"',
      "",
    ].join("\n"),
    "utf8",
  );
  writeFileSync(
    join(root, "secrets.yaml"),
    ["gateway:", '  token: "python-cli-test-token"', ""].join("\n"),
    { encoding: "utf8", mode: 0o600 },
  );
}

function makeWorkspace(): Workspace {
  const parent = makeDir("asg-python-cli-");
  const root = join(parent, "root");
  const work = join(parent, "work");
  mkdirSync(root, { recursive: true });
  mkdirSync(work, { recursive: true });
  writeRealConfig(root);
  writeFixturePlugin(root);
  return { parent, root, work };
}

function workflowScript(): string {
  return [
    "import csv",
    "import hashlib",
    "import json",
    "import pathlib",
    "from asg import discover, publish, resolve, search",
    "",
    "found = discover('Python 验收源', tool='search', match='exact')",
    "assert isinstance(found, dict), type(found)",
    "assert found['page'] == 1 and found['page_size'] == 10, found",
    "assert found['total_pages'] == 1 and isinstance(found['total'], int), found",
    "assert isinstance(found['results'], list), found",
    `matched = [item for item in found if item.get('sourceId') == '${FIXTURE_SOURCE_ID}']`,
    "assert matched, found",
    `hits = search('CSV 验收', engines=[matched[0]['sourceId']])`,
    "assert isinstance(hits, dict), hits",
    "assert isinstance(hits.get('search_id'), str) and hits['search_id'], hits",
    "assert hits.get('page') == 1 and hits.get('page_size') == 5, hits",
    "assert hits.get('total') == 1 and hits.get('total_pages') == 1, hits",
    "assert isinstance(hits.get('results'), list) and len(hits['results']) == 1, hits",
    "assert len(hits) == 1 and hits[0] == hits['results'][0], hits",
    "hit = hits[0]",
    `assert hit['ref'] == '${FIXTURE_REF}', hit`,
    "assert 'fixture:' in hit['text'] and 'from-config' in hit['text'], hit",
    "obj = resolve(hit['ref'])",
    "assert isinstance(obj, dict), type(obj)",
    "assert obj['ref'] == hit['ref'], obj",
    "assert obj['type'] == 'pyfixture.item', obj",
    "data = obj['data']",
    "assert data['address'] == 'item=42', data",
    "assert data['label'] == 'from-config', data",
    "assert data['hasSignal'] is True, data",
    "with open('result.csv', 'w', encoding='utf-8', newline='') as handle:",
    "    writer = csv.writer(handle)",
    "    writer.writerow(['query', 'ref', 'label'])",
    "    writer.writerow(['CSV 验收', hit['ref'], data['label']])",
    "expected = hashlib.sha256(pathlib.Path('result.csv').read_bytes()).hexdigest()",
    "published = publish('result.csv')",
    "assert isinstance(published, dict), type(published)",
    "assert published.get('ref') == 'file@' + expected, published",
    "print(json.dumps({'ref': published['ref'], 'cwd': str(pathlib.Path.cwd().resolve())}, ensure_ascii=False))",
  ].join("\n");
}

function resolveMappingScript(): string {
  return [
    "import pathlib",
    "from collections.abc import Mapping",
    "from asg import publish, resolve, search",
    "",
    "class HitMapping(Mapping):",
    "    def __init__(self, **values):",
    "        self._values = values",
    "    def __getitem__(self, key):",
    "        return self._values[key]",
    "    def __iter__(self):",
    "        return iter(self._values)",
    "    def __len__(self):",
    "        return len(self._values)",
    "",
    `hit = search('CSV 验收', engines=['${FIXTURE_SOURCE_ID}'])[0]`,
    "expected = resolve(hit['ref'])",
    "hit.update({'version': 'v1', 'extra': object(), 'meta': {'raw': b'\\xff'}, 'tags': {1}})",
    "by_hit = resolve(hit)",
    "assert by_hit == expected, (by_hit, expected)",
    "by_mapping = resolve(HitMapping(ref=hit['ref'], version='v1', extra=object()))",
    "assert by_mapping == expected, (by_mapping, expected)",
    "read = resolve(hit['ref'])",
    "read['data']['address'] = 'stale'",
    "read['extra'] = object()",
    "again = resolve(read)",
    "assert again == expected, (again, expected)",
    "pathlib.Path('artifact.txt').write_text('mapping-publish', encoding='utf-8')",
    "published = publish('artifact.txt')",
    "published['extra'] = object()",
    "resolved_file = resolve(published)",
    "assert resolved_file['ok'] is True, resolved_file",
    "assert resolved_file['ref'] == published['ref'], resolved_file",
    "assert resolved_file['ref'].startswith('file@'), resolved_file",
    "print('mapping_ok')",
  ].join("\n");
}

function resolveVersionScript(): string {
  return [
    "from asg import resolve, search",
    "",
    `hit = search('CSV 验收', engines=['${FIXTURE_SOURCE_ID}'])[0]`,
    "ref = hit['ref']",
    "matched = resolve({'ref': ref, 'version': 'v1', 'extra': object()})",
    "assert matched['version'] == 'v1' and matched['ref'] == ref, matched",
    "assert resolve({'ref': ref}, version='v1') == matched",
    "assert resolve({'ref': ref, 'version': 'v1'}, version='v1') == matched",
    "try:",
    "    resolve({'ref': ref, 'version': 'v2', 'extra': object()})",
    "except RuntimeError as exc:",
    "    assert getattr(exc, 'code', None) == 'OBJECT_VERSION_MISMATCH', (exc, getattr(exc, 'code', None))",
    "else:",
    "    raise AssertionError('映射内 version 不匹配未失败')",
    "for mapping, version in [",
    "    ({'ref': ref, 'version': 'wrong'}, 'v1'),",
    "    ({'ref': ref, 'version': 'v1'}, 'wrong'),",
    "]:",
    "    try:",
    "        resolve(mapping, version=version)",
    "    except (ValueError, TypeError, RuntimeError):",
    "        pass",
    "    else:",
    "        raise AssertionError(f'显式 version 冲突未拒绝: {version}')",
    "for bad in (None, 123, {'version': 'v1'}, {'ref': 123}, {'ref': ref, 'version': ''}):",
    "    try:",
    "        resolve(bad)",
    "    except (ValueError, TypeError, RuntimeError):",
    "        pass",
    "    else:",
    "        raise AssertionError(f'非法参数未拒绝: {bad!r}')",
    "print('version_ok')",
  ].join("\n");
}

function outsidePathScript(): string {
  return [
    "import pathlib",
    "from asg import publish",
    "outside = pathlib.Path('..').resolve() / 'outside.csv'",
    "blocked = []",
    "for target in ['../outside.csv', str(outside)]:",
    "    try:",
    "        publish(target)",
    "    except Exception:",
    "        blocked.append(target)",
    "    else:",
    "        raise AssertionError('未拒绝工作目录外路径: ' + target)",
    "assert len(blocked) == 2, blocked",
    "print('blocked=' + str(len(blocked)))",
  ].join("\n");
}

function lastJsonLine(stdout: string): { ref?: unknown; cwd?: unknown } {
  const line = stdout.trim().split(/\r?\n/).filter(Boolean).at(-1) ?? "";
  return JSON.parse(line) as { ref?: unknown; cwd?: unknown };
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("asg python 本地脚本命令", () => {
  it("-c 纯计算不依赖 gateway.yaml 或网关启动，且 cwd 为调用目录", () => {
    const work = makeDir("asg-python-work-");
    const root = makeDir("asg-python-empty-root-");
    writeFileSync(join(work, "marker.txt"), "本地可信脚本", "utf8");

    const result = runAsg({
      root,
      cwd: work,
      args: [
        "-c",
        [
          "import pathlib",
          "print('calc=' + str(6 * 7))",
          "print('cwd=' + str(pathlib.Path.cwd().resolve()))",
          "print('marker=' + pathlib.Path('marker.txt').read_text(encoding='utf-8'))",
        ].join("\n"),
      ],
    });

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("calc=42");
    expect(result.stdout).toContain(`cwd=${realpathSync(work)}`);
    expect(result.stdout).toContain("marker=本地可信脚本");
  });

  it("脚本路径从调用目录解析并在调用目录执行，不依赖 gateway.yaml", () => {
    const work = makeDir("asg-python-script-");
    const root = makeDir("asg-python-empty-root-");
    mkdirSync(join(work, "scripts"), { recursive: true });
    writeFileSync(
      join(work, "scripts", "task.py"),
      [
        "import pathlib",
        "print('script_ok')",
        "print('cwd=' + str(pathlib.Path.cwd().resolve()))",
      ].join("\n"),
      "utf8",
    );

    const result = runAsg({ root, cwd: work, args: ["scripts/task.py"] });

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("script_ok");
    expect(result.stdout).toContain(`cwd=${realpathSync(work)}`);
  });

  it("- 从 stdin 读取并真实执行脚本", () => {
    const work = makeDir("asg-python-stdin-");
    const root = makeDir("asg-python-empty-root-");

    const result = runAsg({
      root,
      cwd: work,
      args: ["-"],
      input: [
        "import pathlib",
        "print('stdin_ok')",
        "print('cwd=' + str(pathlib.Path.cwd().resolve()))",
      ].join("\n"),
    });

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("stdin_ok");
    expect(result.stdout).toContain(`cwd=${realpathSync(work)}`);
  });

  it("真实配置与本地 V2 插件经 --root 完成 discover→search→resolve→CSV→publish", () => {
    const workspace = makeWorkspace();

    const result = runAsg({
      root: workspace.root,
      cwd: workspace.work,
      args: ["-c", workflowScript()],
    });

    expect(result.status, result.stderr).toBe(0);
    const output = lastJsonLine(result.stdout);
    const csv = readFileSync(join(workspace.work, "result.csv"));
    const expectedRef = `file@${createHash("sha256").update(csv).digest("hex")}`;
    expect(output.ref).toBe(expectedRef);
    expect(output.cwd).toBe(realpathSync(workspace.work));
    expect(csv.toString("utf8")).toContain("CSV 验收");
  });

  it("独立脚本验证 resolve 接受 Mapping、再读已读对象并读取 publish 的 file@", () => {
    const workspace = makeWorkspace();

    const result = runAsg({
      root: workspace.root,
      cwd: workspace.work,
      args: ["-c", resolveMappingScript()],
    });

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("mapping_ok");
  });

  it("独立脚本验证 resolve 传递内含 version、拒绝版本不匹配与显式冲突", () => {
    const workspace = makeWorkspace();

    const result = runAsg({
      root: workspace.root,
      cwd: workspace.work,
      args: ["-c", resolveVersionScript()],
    });

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("version_ok");
  });

  it("publish 拒绝调用工作目录外的相对与绝对路径", () => {
    const workspace = makeWorkspace();
    writeFileSync(join(workspace.parent, "outside.csv"), "outside", "utf8");

    const result = runAsg({
      root: workspace.root,
      cwd: workspace.work,
      args: ["-c", outsidePathScript()],
    });

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("blocked=2");
  });

  it("--json 下非零退出输出单行失败 JSON 并透传退出码", () => {
    const work = makeDir("asg-python-json-");
    const root = makeDir("asg-python-empty-root-");

    const result = runAsg({
      root,
      cwd: work,
      json: true,
      args: ["-c", "import sys\nprint('partial')\nsys.exit(7)"],
    });

    expect(result.status, result.stderr).toBe(7);
    const lines = result.stdout.trim().split(/\r?\n/).filter(Boolean);
    expect(lines).toHaveLength(1);
    const payload = JSON.parse(lines[0]!) as { ok?: unknown; data?: { exit_code?: unknown; exitCode?: unknown } };
    expect(payload.ok).toBe(false);
    expect(payload.data?.exit_code).toBe(7);
    expect(payload.data).not.toHaveProperty("exitCode");
  });

  it("真实 CLI 本地 discover 分页自动迭代 54 项能力且显式 page 只读指定页", () => {
    const workspace = makeWorkspace();
    writeBulkPlugin(workspace.root);
    const result = runAsg({
      root: workspace.root,
      cwd: workspace.work,
      args: [
        "-c",
        [
          "from asg import discover",
          "rows = discover('bulk-cli', tool='search', match='regex', limit=50)",
          "assert rows['page'] == 1 and rows['page_size'] == 50, rows",
          "assert rows['total'] == 54 and rows['total_pages'] == 2, rows",
          "assert len(rows) == 50 and len(rows['results']) == 50, rows",
          "assert rows[0] == rows['results'][0], rows",
          "items = list(discover('bulk-cli', tool='search', match='regex', limit=50))",
          "cats = [r['capability']['category'] for r in items]",
          "assert len(cats) == 54 and len(set(cats)) == 54, len(cats)",
          "page2 = list(discover('bulk-cli', tool='search', match='regex', limit=50, page=2))",
          "assert len(page2) == 4 and page2[-1]['capability']['category'] == 'bulk_54', page2",
          "print('bulk-cli-ok')",
        ].join("\n"),
      ],
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim()).toBe("bulk-cli-ok");
  });

  it("discover() 无参默认列出夹具源，非法关键字以稳定 .code 报错", () => {
    const workspace = makeWorkspace();
    const result = runAsg({
      root: workspace.root,
      cwd: workspace.work,
      args: [
        "-c",
        [
          "from asg import discover",
          "items = discover()",
          "assert isinstance(items, dict), type(items)",
          "assert items['page'] == 1 and items['page_size'] == 10, items",
          "assert items['total_pages'] == 1 and items['total'] >= len(items['results']) > 0, items",
          `assert any(item.get('sourceId') == '${FIXTURE_SOURCE_ID}' for item in items), items`,
          "assert any(item.get('sourceId') == 'builtin:web' for item in items), items",
          "try:",
          "    discover(unknown=1)",
          "except RuntimeError as exc:",
          "    assert exc.code == 'PYTHON_BRIDGE_INVALID_PARAMS', getattr(exc, 'code', None)",
          "    print('invalid_code=' + exc.code)",
          "else:",
          "    raise AssertionError('未拒绝非法关键字')",
        ].join("\n"),
      ],
    });

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("invalid_code=PYTHON_BRIDGE_INVALID_PARAMS");
  });
});
