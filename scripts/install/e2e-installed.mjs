#!/usr/bin/env node
/**
 * 安装后真实 E2E：稳定入口 python --mcp，临时 V2 夹具，discover/模糊 search/resolve/fetch/publish。
 * 覆盖 search 分页结构（search_id/results/分页与展示元数据）、discover 目录分页元数据、
 * 对象 links/分页 data.items、scope 搜索与越界拒绝、Python fetch 候选/引用，并保持原搜索与文件交付验证。
 * 同时验证随包解释器无需 packages 即可导入 Polars、RapidFuzz、XlsxWriter，并交付 CSV 与分组 XLSX。
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const USAGE = "用法: node scripts/install/e2e-installed.mjs <installRoot> <workDir>";
const FIXTURE_ID = "e2e-fixture";
const FIXTURE_SOURCE_ID = "gateway.search:e2efixture";
const FIXTURE_REF = "e2e-fixture@item=42";
const VARIANT_REF = "e2e-fixture@item=43";
const EXTRA_REF = "e2e-fixture@item=44";
const APPROXIMATE_SOURCE = "e2efixtrue";
const APPROXIMATE_TITLE = "fixture:CSV 验受:default-label";
const FIXTURE_URL = "https://asg-fixture.invalid/e2e";
const FIXTURE_FETCH_TEXT = "fixture-fetch:default-label:/e2e";
const FIXTURE_ITEMS = {
  "item=42": { title: "CSV 验收报告", group: "验收", amount: "金额 1,234.50 元" },
  "item=43": { title: "变体附加记录", group: "验收", amount: "金额 80.00 元" },
  "item=44": { title: "补充核验记录", group: "变体", amount: "金额 99.00 元" },
};
const COLLECTION_REF = "e2e-fixture@collection=2";
const COLLECTION_NEXT_REF = "e2e-fixture@collection=3";
const COLLECTION_PREV_REF = "e2e-fixture@collection=1";
const FIXTURE_PAGES = {
  "collection=1": {
    page: 1,
    version: "c1",
    items: [{ ref: FIXTURE_REF, text: FIXTURE_ITEMS["item=42"].title }],
    links: {
      next: { ref: COLLECTION_REF, text: "下一页", version: "c2" },
    },
  },
  "collection=2": {
    page: 2,
    version: "c2",
    items: [{ ref: VARIANT_REF, text: FIXTURE_ITEMS["item=43"].title }],
    links: {
      next: { ref: COLLECTION_NEXT_REF, text: "下一页", version: "c3" },
      prev: { ref: COLLECTION_PREV_REF, text: "上一页", version: "c1" },
    },
  },
  "collection=3": {
    page: 3,
    version: "c3",
    items: [{ ref: EXTRA_REF, text: FIXTURE_ITEMS["item=44"].title }],
    links: {
      prev: { ref: COLLECTION_REF, text: "上一页", version: "c2" },
    },
  },
};

const FIXTURE_MANIFEST = {
  id: FIXTURE_ID,
  name: "E2E Fixture",
  version: "1.0.0",
  api_version: 2,
  description: "安装后 E2E 临时夹具",
  provides: ["search", "fetch"],
  entry: "index.mjs",
  fetch_channels: [{ id: "e2efixture:local", name: "E2E Local", description: "本地夹具抓取通道" }],
  search_engines: [
    { id: FIXTURE_SOURCE_ID, name: "Python 验收源", description: "用于安装后验收的本地搜索源" },
  ],
  objects: [
    {
      type: "e2efixture.item",
      description: "安装后验收对象",
      searchable: true,
      schema: { type: "object", properties: { address: { type: "string" } } },
    },
    {
      type: "collection",
      description: "安装后分页集合对象",
      schema: {
        type: "object",
        properties: {
          items: {
            type: "array",
            items: {
              type: "object",
              properties: {
                ref: { type: "string" },
                text: { type: "string" },
              },
            },
          },
        },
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
};

const FIXTURE_ENTRY = `
export const engine = {
  id: "${FIXTURE_SOURCE_ID}",
  group: "gateway.search",
  name: "e2efixture",
  kind: "gateway",
  displayName: "Python 验收源",
  description: "用于安装后 E2E 的本地搜索源",
  capabilities: () => [{ category: "general", requiresQuery: true, description: "本地验收搜索" }],
  available: () => true,
  enabled: (ctx) => ctx.pluginConfig?.enabled !== false,
  runtime: {
    kind: "search",
    search: async (query, options, ctx) => {
      const label = ctx.pluginConfig?.label ?? "missing";
      if (options.scope) {
        const { ref, version } = options.scope;
        if (ref !== "${FIXTURE_REF}" || version !== "v1") {
          return {
            ok: false,
            latencyMs: 1,
            error: { kind: "invalid", message: "scope 越界：" + ref + "@" + version },
          };
        }
        return {
          ok: true,
          latencyMs: 1,
          results: [{
            ref: "${FIXTURE_REF}",
            text: "fixture-scope:" + query + ":" + label + ":" + ref + ":" + version,
            score: 0.99,
          }],
        };
      }
      const results = [{
        ref: "${FIXTURE_REF}",
        text: "fixture:CSV 验收:" + label,
        score: 0.99,
      }];
      if (query === "变体") {
        results.push(
          { ref: "${VARIANT_REF}", text: "变体附加记录", score: 0.98 },
          { ref: "${EXTRA_REF}", text: "补充扩展记录", score: 0.97 },
        );
      }
      return {
        ok: true,
        latencyMs: 1,
        results,
        display: { items: results.map((item) => ({ title: "Fixture", content: item.text, engines: ["e2efixture"] })) },
      };
    },
  },
};

export const fetch = {
  match: (url) => url.hostname === "asg-fixture.invalid",
  enabled: (ctx) => ctx.pluginConfig?.enabled !== false,
  available: () => true,
  capabilities: [{ name: "page", description: "本地夹具抓取" }],
  async fetch(url, ctx) {
    const label = ctx.pluginConfig?.label ?? "missing";
    const body = "fixture-fetch:" + label + ":" + url.pathname;
    return {
      ok: true,
      status: 200,
      contentType: "text/plain",
      finalUrl: url.href,
      bytes: Buffer.from(body, "utf8"),
    };
  },
};

const items = ${JSON.stringify(FIXTURE_ITEMS)};
const collections = ${JSON.stringify(FIXTURE_PAGES)};

export const resolve = async (address, options, ctx) => {
  if (address.startsWith("collection=")) {
    const collection = collections[address];
    if (!collection) {
      const error = new Error("分页越界：" + address);
      error.code = "OBJECT_NOT_FOUND";
      throw error;
    }
    return {
      type: "collection",
      data: { page: collection.page, items: collection.items },
      version: collection.version,
      links: collection.links,
    };
  }
  return {
    type: "e2efixture.item",
    data: {
      address,
      label: ctx.pluginConfig?.label ?? "missing",
      hasSignal: typeof options.signal?.aborted === "boolean",
      ...(items[address] ?? {}),
    },
    version: "v1",
    links: {
      collection: { ref: "${COLLECTION_REF}", text: "验收集合", version: "c2" },
    },
  };
};
`;

function readJson(file) {
  return JSON.parse(readFileSync(file, "utf8"));
}

function assertInstalled(root) {
  const installed = readJson(join(root, "data", "installed.json"));
  const current = readJson(join(root, "data", "current.json"));
  const version = installed.current?.version;
  assert.equal(typeof version, "string", "installed.json 缺少当前版本");
  assert.ok(version.trim().length > 0, "installed.json 当前版本为空");
  assert.equal(current.version, version, "current.json 版本与 installed.json 不一致");
  const installedDir = resolve(root, installed.current.dir);
  const currentDir = resolve(root, current.dir);
  assert.equal(currentDir, installedDir, "current.json 目录与 installed.json 不一致");
  const versionJson = readJson(join(currentDir, "version.json"));
  assert.equal(versionJson.version, version, "version.json 版本不一致");
  const sha = String(process.env.GITHUB_SHA ?? "").trim();
  if (sha) assert.equal(versionJson.commit, sha, "version.json.commit 与 GITHUB_SHA 不一致");
  const pins = readJson(join(currentDir, "runtime", "pins.json"));
  assert.equal(typeof pins?.python?.version, "string", "runtime/pins.json 缺少 python.version");
  return { pythonVersion: pins.python.version, currentDir };
}

function createFixture(root) {
  const dir = join(root, "data", "extensions", FIXTURE_ID);
  assert.equal(existsSync(dir), false, `临时夹具目录已存在：${dir}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "asg-extension.json"),
    JSON.stringify(FIXTURE_MANIFEST, null, 2),
    "utf8",
  );
  writeFileSync(join(dir, "index.mjs"), FIXTURE_ENTRY, "utf8");
  return () => rmSync(dir, { recursive: true, force: true });
}

function pythonCode(root, work, pythonVersion) {
  return [
    "import csv, hashlib, json, pathlib, platform, sqlite3, ssl, sys, zipfile",
    "from decimal import Decimal",
    "import polars as pl, rapidfuzz, xlsxwriter",
    "from rapidfuzz import fuzz",
    "",
    "def reject(label, fn, error_type):",
    "    try:",
    "        fn()",
    "    except error_type as exc:",
    "        return exc",
    "    raise AssertionError(label + ' 未被拒绝')",
    "",
    `INSTALL_ROOT = pathlib.Path(${JSON.stringify(root)}).resolve()`,
    `WORK_DIR = pathlib.Path(${JSON.stringify(work)}).resolve()`,
    "EXECUTABLE = pathlib.Path(sys.executable).resolve()",
    "assert EXECUTABLE.is_relative_to(INSTALL_ROOT), (EXECUTABLE, INSTALL_ROOT)",
    "parts = EXECUTABLE.relative_to(INSTALL_ROOT).parts",
    "assert any(parts[i:i + 3] == ('runtime', 'python', 'interpreter') for i in range(len(parts) - 2)), EXECUTABLE",
    `assert platform.python_version() == ${JSON.stringify(pythonVersion)}, platform.python_version()`,
    "for module in (pl, rapidfuzz, xlsxwriter):",
    "    location = pathlib.Path(module.__file__).resolve()",
    "    assert location.is_relative_to(INSTALL_ROOT), (module.__name__, location)",
    "assert fuzz.WRatio('验收', '验收') == 100, rapidfuzz.__version__",
    "ssl.create_default_context()",
    "conn = sqlite3.connect(':memory:')",
    "assert conn.execute('select 1').fetchone() == (1,)",
    "conn.close()",
    "assert pathlib.Path.cwd().resolve() == WORK_DIR, pathlib.Path.cwd().resolve()",
    "",
    "def search_page(result, label, total=None):",
    "    assert isinstance(result, dict), (label, type(result), result)",
    "    assert isinstance(result.get('search_id'), str) and result['search_id'], (label, result)",
    "    assert result.get('page') == 1, (label, result)",
    "    assert isinstance(result.get('page_size'), int) and result['page_size'] > 0, (label, result)",
    "    assert isinstance(result.get('total'), int) and result['total'] >= 0, (label, result)",
    "    assert isinstance(result.get('total_pages'), int) and result['total_pages'] >= 1, (label, result)",
    "    expected_pages = max(1, (result['total'] + result['page_size'] - 1) // result['page_size'])",
    "    assert result['total_pages'] == expected_pages, (label, result)",
    "    assert isinstance(result.get('results'), list), (label, result)",
    "    assert len(result['results']) <= result['page_size'], (label, result)",
    "    assert isinstance(result.get('partial'), bool), (label, result)",
    "    for key in ('answers', 'corrections', 'suggestions', 'infoboxes'):",
    "        assert isinstance(result.get(key), list), (label, key, result)",
    "    if total is not None:",
    "        assert result['total'] == total, (label, result)",
    "    return result",
    "",
    "def catalog_page(result, label):",
    "    assert isinstance(result, dict), (label, type(result), result)",
    "    assert result.get('page') == 1, (label, result)",
    "    assert isinstance(result.get('page_size'), int) and result['page_size'] >= 1, (label, result)",
    "    assert isinstance(result.get('total'), int) and result['total'] >= 1, (label, result)",
    "    assert isinstance(result.get('total_pages'), int) and result['total_pages'] >= 1, (label, result)",
    "    expected_pages = max(1, (result['total'] + result['page_size'] - 1) // result['page_size'])",
    "    assert result['total_pages'] == expected_pages, (label, result)",
    "    assert isinstance(result.get('results'), list), (label, result)",
    "    assert len(result['results']) <= result['page_size'], (label, result)",
    "    assert result['total'] >= len(result['results']), (label, result)",
    "    return result",
    "",
    `direct_hits = search_page(search('42', engines=[${JSON.stringify(FIXTURE_SOURCE_ID)}]), 'direct', total=1)`,
    "assert len(direct_hits['results']) == 1, direct_hits",
    `assert direct_hits['results'][0]['ref'] == ${JSON.stringify(FIXTURE_REF)}, direct_hits`,
    "",
    `found = catalog_page(discover('Python 验收源', tool='search', match='exact'), 'found')`,
    `objects = catalog_page(discover('e2efixture.item', tool='object', match='exact'), 'objects')`,
    `assert any(x['sourceId'] == '${FIXTURE_ID}' and x['capability']['searchable'] for x in objects['results']), objects`,
    `matched = [item for item in found['results'] if item.get('sourceId') == ${JSON.stringify(FIXTURE_SOURCE_ID)}]`,
    "assert matched, found",
    `fetch_found = catalog_page(discover(${JSON.stringify(FIXTURE_ID)}, tool='fetch', match='exact'), 'fetch_found')`,
    `assert any(item.get('sourceId') == ${JSON.stringify(FIXTURE_ID)} for item in fetch_found['results']), fetch_found`,
    "",
    `exact_hits = search_page(search('CSV 验收', engines=matched, categories=[matched[0]]), 'exact', total=1)`,
    "assert len(exact_hits['results']) == 1, exact_hits",
    `assert [item['ref'] for item in exact_hits['results']] == [${JSON.stringify(FIXTURE_REF)}], exact_hits`,
    "",
    `hits = search_page(search('CSV 验收', engines=[${JSON.stringify(APPROXIMATE_SOURCE)}], match='fuzzy', variants=['变体']), 'fuzzy')`,
    "assert hits['results'], hits",
    "refs = [item['ref'] for item in hits]",
    `assert set(refs) == {${JSON.stringify(FIXTURE_REF)}, ${JSON.stringify(VARIANT_REF)}, ${JSON.stringify(EXTRA_REF)}}, refs`,
    `hit = next(item for item in hits if item['ref'] == ${JSON.stringify(FIXTURE_REF)})`,
    `assert hit['ref'] == ${JSON.stringify(FIXTURE_REF)}, hit`,
    "assert 'fixture:' in hit['text'] and 'default-label' in hit['text'], hit",
    "obj = resolve(hit)",
    "assert isinstance(obj, dict), type(obj)",
    "assert obj['ref'] == hit['ref'], obj",
    "assert obj['type'] == 'e2efixture.item', obj",
    "assert obj.get('version') == 'v1', obj",
    "data = obj['data']",
    "assert data['address'] == 'item=42', data",
    "assert data['label'] == 'default-label', data",
    "assert data['hasSignal'] is True, data",
    "",
    `fuzzy_match_result = fuzzy_match(${JSON.stringify(APPROXIMATE_TITLE)}, hits, key='text')`,
    "assert fuzzy_match_result is hit, (fuzzy_match_result, hit)",
    `fuzzy_hits = fuzzy_search(${JSON.stringify(APPROXIMATE_TITLE)}, hits, key='text')`,
    "assert fuzzy_hits and fuzzy_hits[0] is hit, fuzzy_hits",
    "assert all(any(item is candidate for candidate in hits) for item in fuzzy_hits), fuzzy_hits",
    `fuzzy_obj = resolve(${JSON.stringify(APPROXIMATE_TITLE)}, candidates=hits, match='fuzzy')`,
    "assert isinstance(fuzzy_obj, dict), type(fuzzy_obj)",
    "assert fuzzy_obj['ref'] == obj['ref'] and fuzzy_obj['type'] == obj['type'], fuzzy_obj",
    "assert fuzzy_obj['version'] == obj['version'], fuzzy_obj",
    "assert fuzzy_obj['data'] == obj['data'], fuzzy_obj",
    "ambiguous = [",
    `    {'ref': ${JSON.stringify(FIXTURE_REF)}, 'text': '同名对象'},`,
    `    {'ref': ${JSON.stringify(VARIANT_REF)}, 'text': '同名对象'},`,
    "]",
    "reject('同名歧义 resolve', lambda: resolve('同名对象', candidates=ambiguous, match='fuzzy'), ValueError)",
    "version_error = reject('resolve 版本不匹配', lambda: resolve(hit['ref'], version='v2'), RuntimeError)",
    "assert getattr(version_error, 'code', None) == 'OBJECT_VERSION_MISMATCH', version_error",
    "reject('resolve 映射版本冲突', lambda: resolve({**hit, 'version': 'v1'}, version='v2'), ValueError)",
    "",
    `scoped_hits = search_page(search('CSV 验收', scope=obj), 'scoped', total=1)`,
    "assert len(scoped_hits['results']) == 1, scoped_hits",
    "scoped_hit = scoped_hits['results'][0]",
    `assert scoped_hit['ref'] == ${JSON.stringify(FIXTURE_REF)}, scoped_hit`,
    `assert 'fixture-scope:CSV 验收:default-label:${FIXTURE_REF}:v1' in scoped_hit['text'], scoped_hit`,
    "",
    `item_links = obj['links']`,
    "assert isinstance(item_links, dict) and 'collection' in item_links, item_links",
    `collection_link = item_links['collection']`,
    `assert collection_link['ref'] == ${JSON.stringify(COLLECTION_REF)}, collection_link`,
    "collection = resolve(collection_link)",
    "assert isinstance(collection, dict), type(collection)",
    `assert collection['ref'] == ${JSON.stringify(COLLECTION_REF)}, collection`,
    "assert collection['type'] == 'collection', collection",
    "assert collection['version'] == 'c2', collection",
    "page_items = collection['data']['items']",
    "assert isinstance(page_items, list) and len(page_items) == 1, page_items",
    `assert page_items[0]['ref'] == ${JSON.stringify(VARIANT_REF)}, page_items`,
    "assert page_items[0]['text'] == '变体附加记录', page_items",
    "links = collection['links']",
    "assert isinstance(links, dict) and set(links) == {'next', 'prev'}, links",
    `assert links['next']['ref'] == ${JSON.stringify(COLLECTION_NEXT_REF)}, links`,
    "assert links['next']['text'] == '下一页' and links['next']['version'] == 'c3', links",
    `assert links['prev']['ref'] == ${JSON.stringify(COLLECTION_PREV_REF)}, links`,
    "assert links['prev']['text'] == '上一页' and links['prev']['version'] == 'c1', links",
    "next_page = resolve('下一页', match='fuzzy', candidates=links)",
    `assert next_page['ref'] == ${JSON.stringify(COLLECTION_NEXT_REF)}, next_page`,
    "assert next_page['type'] == 'collection' and next_page['version'] == 'c3', next_page",
    `assert next_page['data']['items'][0]['ref'] == ${JSON.stringify(EXTRA_REF)}, next_page`,
    "assert set(next_page['links']) == {'prev'}, next_page",
    `assert next_page['links']['prev']['ref'] == ${JSON.stringify(COLLECTION_REF)}, next_page`,
    "prev_page = resolve('上一页', match='fuzzy', candidates=links)",
    `assert prev_page['ref'] == ${JSON.stringify(COLLECTION_PREV_REF)}, prev_page`,
    `assert prev_page['data']['items'][0]['ref'] == ${JSON.stringify(FIXTURE_REF)}, prev_page`,
    "assert set(prev_page['links']) == {'next'}, prev_page",
    `assert prev_page['links']['next']['ref'] == ${JSON.stringify(COLLECTION_REF)}, prev_page`,
    `reject('集合分页越界', lambda: resolve(${JSON.stringify("e2e-fixture@collection=9")}), RuntimeError)`,
    "reject('search 非 searchable scope 越界', lambda: search('CSV 验收', scope=collection), RuntimeError)",
    "",
    "fetched_candidate = fetch(hit)",
    "assert isinstance(fetched_candidate, dict) and fetched_candidate.get('ok') is True, fetched_candidate",
    `assert fetched_candidate.get('ref') == ${JSON.stringify(FIXTURE_REF)}, fetched_candidate`,
    "assert (fetched_candidate.get('data') or {}).get('address') == 'item=42', fetched_candidate",
    `fetched_ref = fetch(${JSON.stringify(FIXTURE_REF)})`,
    "assert isinstance(fetched_ref, dict) and fetched_ref.get('ok') is True, fetched_ref",
    `assert fetched_ref.get('ref') == ${JSON.stringify(FIXTURE_REF)}, fetched_ref`,
    "assert (fetched_ref.get('data') or {}).get('address') == 'item=42', fetched_ref",
    "fetched_next = fetch('下一页', match='fuzzy', candidates=links)",
    "assert isinstance(fetched_next, dict) and fetched_next.get('ok') is True, fetched_next",
    `assert fetched_next.get('ref') == ${JSON.stringify(COLLECTION_NEXT_REF)}, fetched_next`,
    "assert (fetched_next.get('data') or {}).get('page') == 3, fetched_next",
    "fetched_prev = fetch('上一页', match='fuzzy', candidates=links)",
    "assert isinstance(fetched_prev, dict) and fetched_prev.get('ok') is True, fetched_prev",
    `assert fetched_prev.get('ref') == ${JSON.stringify(COLLECTION_PREV_REF)}, fetched_prev`,
    "assert (fetched_prev.get('data') or {}).get('page') == 1, fetched_prev",
    "",
    "amount = parse_text('金额 1,234.50 元', 'number')",
    "assert type(amount) is Decimal and amount == Decimal('1234.50'), (type(amount), amount)",
    "resolved_by_ref = {}",
    "for item in hits:",
    "    resolved = resolve(item)",
    "    resolved_by_ref[resolved['ref']] = resolved",
    `assert set(resolved_by_ref) == {${JSON.stringify(FIXTURE_REF)}, ${JSON.stringify(VARIANT_REF)}, ${JSON.stringify(EXTRA_REF)}}, resolved_by_ref`,
    "rows = []",
    "for ref, resolved in resolved_by_ref.items():",
    "    item = resolved['data']",
    "    rows.append({",
    "        'ref': ref,",
    "        'title': item['title'],",
    "        'group': item['group'],",
    "        'amount': item['amount'],",
    "        'cents': int(parse_text(item['amount'], 'number') * 100),",
    "    })",
    "frame = pl.DataFrame({'group': [row['group'] for row in rows], 'cents': [row['cents'] for row in rows]})",
    "summary = (",
    "    frame.group_by('group')",
    "    .agg(pl.col('cents').sum().alias('total_cents'), pl.len().alias('count'))",
    "    .sort('group')",
    ")",
    "totals = {row['group']: row['total_cents'] for row in summary.to_dicts()}",
    "counts = {row['group']: row['count'] for row in summary.to_dicts()}",
    "assert totals == {'验收': 131450, '变体': 9900}, totals",
    "assert counts == {'验收': 2, '变体': 1}, counts",
    "with xlsxwriter.Workbook('verify.xlsx') as workbook:",
    "    sheet = workbook.add_worksheet('分组汇总')",
    "    sheet.write_row(0, 0, ['分组', '合计分', '笔数'])",
    "    for index, row in enumerate(summary.to_dicts(), 1):",
    "        sheet.write_row(index, 0, [row['group'], row['total_cents'], row['count']])",
    "    detail = workbook.add_worksheet('明细')",
    "    detail.write_row(0, 0, ['引用', '标题', '分组', '金额', '分'])",
    "    for index, row in enumerate(rows, 1):",
    "        detail.write_row(index, 0, [row['ref'], row['title'], row['group'], row['amount'], row['cents']])",
    "with zipfile.ZipFile('verify.xlsx') as archive:",
    "    assert archive.testzip() is None, 'verify.xlsx 损坏'",
    "    workbook_xml = archive.read('xl/workbook.xml').decode('utf-8')",
    "    assert '分组汇总' in workbook_xml and '明细' in workbook_xml, workbook_xml",
    "    sheet_xml = archive.read('xl/worksheets/sheet1.xml')",
    "    assert b'131450' in sheet_xml and b'9900' in sheet_xml, sheet_xml",
    "",
    `fetched = fetch(${JSON.stringify(FIXTURE_URL)})`,
    "assert isinstance(fetched, dict) and fetched.get('ok') is True, fetched",
    `assert ${JSON.stringify(FIXTURE_FETCH_TEXT)} in fetched['text'], fetched`,
    "",
    "with open('out.csv', 'w', encoding='utf-8', newline='') as handle:",
    "    writer = csv.writer(handle)",
    "    writer.writerow(['query', 'ref', 'type', 'version', 'label', 'fetch', 'next_ref', 'next_version', 'next_text', 'scope_ref'])",
    "    writer.writerow(['CSV 验收', obj['ref'], obj['type'], obj['version'], data['label'], fetched['text'].strip(), next_page['ref'], next_page['version'], next_page['data']['items'][0]['text'], scoped_hit['ref']])",
    "expected = hashlib.sha256(pathlib.Path('out.csv').read_bytes()).hexdigest()",
    "published = publish('out.csv')",
    "assert isinstance(published, dict) and published.get('ref') == 'file@' + expected, published",
    "file_obj = resolve(published)",
    "assert isinstance(file_obj, dict), type(file_obj)",
    "assert file_obj.get('ref') == published['ref'], file_obj",
    "assert file_obj.get('version') == expected, file_obj",
    "assert file_obj.get('type') == 'file', file_obj",
    "assert file_obj.get('data', {}).get('id') == expected, file_obj",
    "expected_xlsx = hashlib.sha256(pathlib.Path('verify.xlsx').read_bytes()).hexdigest()",
    "published_xlsx = publish('verify.xlsx')",
    "assert isinstance(published_xlsx, dict) and published_xlsx.get('ref') == 'file@' + expected_xlsx, published_xlsx",
    "xlsx_obj = resolve(published_xlsx)",
    "assert isinstance(xlsx_obj, dict), type(xlsx_obj)",
    "assert xlsx_obj.get('ref') == published_xlsx['ref'], xlsx_obj",
    "assert xlsx_obj.get('version') == expected_xlsx, xlsx_obj",
    "assert xlsx_obj.get('type') == 'file', xlsx_obj",
    "assert xlsx_obj.get('data', {}).get('id') == expected_xlsx, xlsx_obj",
    "print(json.dumps({",
    "    'ref': published['ref'],",
    "    'version': file_obj['version'],",
    "    'xlsx': {'ref': published_xlsx['ref'], 'version': xlsx_obj['version']},",
    "    'totals': totals,",
    "    'counts': counts,",
    "    'collection': {'ref': collection['ref'], 'next': next_page['ref'], 'prev': prev_page['ref'], 'items': len(page_items)},",
    "}))",
  ].join("\n");
}

function resultText(result) {
  return (result.content ?? [])
    .filter((block) => block.type === "text")
    .map((block) => block.text ?? "")
    .join("\n");
}

async function callPython(root, work, code) {
  const client = new Client({ name: "asg-e2e-installed", version: "1.0.0" });
  let protocolError;
  client.onerror = (error) => {
    protocolError = error;
  };
  // 不传 env，沿用 SDK 默认安全环境（不含 ASG_PYTHON 与 CI 密钥）；不传 packages，验证随包预装依赖。
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [join(root, "bin", "asg.mjs"), "python", "--mcp"],
    cwd: work,
  });
  try {
    await client.connect(transport);
    const result = await client.callTool({ name: "python", arguments: { code } });
    assert.ok(!protocolError, `MCP 协议错误：${protocolError}`);
    assert.ok(!result.isError, `Python 调用失败：${resultText(result)}`);
    const sc = result.structuredContent;
    assert.ok(sc, "缺少 structuredContent");
    assert.equal(sc.exit_code, 0, `退出码非 0：${sc.stderr}`);
    return JSON.parse(sc.stdout.trim());
  } finally {
    await client.close();
  }
}

/** 在已安装的网关上使用原有 /mcp 连接，验证内嵌解释器和插件宿主。 */
async function checkHttpPython(url, token) {
  const client = new Client({ name: "asg-http-e2e", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    requestInit: { headers: token ? { Authorization: `Bearer ${token}` } : {} },
  });
  try {
    await client.connect(transport);
    const { tools } = await client.listTools();
    const names = tools.map((tool) => tool.name);
    for (const name of ["python", "search", "fetch"]) assert.ok(names.includes(name), `HTTP 缺少 ${name}`);
    const code = [
      "import polars, pathlib",
      `search_result = search('42', engines=['${FIXTURE_SOURCE_ID}'])`,
      "assert isinstance(search_result, dict), type(search_result)",
      "assert isinstance(search_result.get('search_id'), str) and search_result['search_id'], search_result",
      "assert search_result.get('page') == 1 and search_result.get('total') == 1, search_result",
      "assert search_result.get('total_pages') == 1 and isinstance(search_result.get('page_size'), int), search_result",
      "assert isinstance(search_result.get('results'), list) and len(search_result['results']) == 1, search_result",
      "hit = search_result['results'][0]",
      "pathlib.Path('hit.txt').write_text(fetch(hit)['ref'], encoding='utf-8')",
      "print(resolve(publish('hit.txt'))['ref'])",
    ].join("\n");
    const result = await client.callTool({ name: "python", arguments: { code } });
    assert.ok(!result.isError, resultText(result));
    const expected = `file@${createHash("sha256").update(FIXTURE_REF).digest("hex")}`;
    assert.equal(result.structuredContent?.stdout.trim(), expected);
    console.log(`[e2e] HTTP /mcp → python → search → fetch → publish → resolve: ${expected}`);
  } finally {
    await transport.terminateSession().catch(() => {});
    await client.close();
  }
}

async function verifyInstalledHttp(root, currentDir) {
  const entry = (file) => pathToFileURL(join(currentDir, "dist", file)).href;
  const { createServer, startHttpServer, closeGatewayRuntime } = await import(entry("server.js"));
  const { loadSettings } = await import(entry("settings/index.js"));
  const { Logger } = await import(entry("logger.js"));
  const previous = process.cwd();
  const logger = new Logger("error");
  let http;
  try {
    process.chdir(root);
    const { settings, secrets } = loadSettings();
    settings.gateway.host = "127.0.0.1";
    settings.gateway.port = 0;
    settings.ad_filter.enabled = false;
    http = await startHttpServer({ settings, secrets, logger }, createServer);
    await checkHttpPython(http.url, secrets.gateway.token);
  } finally {
    await http?.close();
    await closeGatewayRuntime();
    logger.close();
    process.chdir(previous);
  }
}

async function main(argv) {
  assert.equal(argv.length, 2, USAGE);
  assert.ok(argv.every(Boolean), USAGE);
  const root = resolve(argv[0]);
  const work = resolve(argv[1]);
  const { pythonVersion, currentDir } = assertInstalled(root);
  mkdirSync(work, { recursive: true });
  const cleanup = createFixture(root);
  try {
    const code = pythonCode(root, work, pythonVersion);
    const payload = await callPython(root, work, code);
    await verifyInstalledHttp(root, currentDir);
    const csv = readFileSync(join(work, "out.csv"));
    const digest = createHash("sha256").update(csv).digest("hex");
    assert.equal(payload.ref, `file@${digest}`, "发布引用与 CSV 摘要不一致");
    assert.equal(payload.version, digest, "file 对象版本与 CSV 摘要不一致");
    const text = csv.toString("utf8");
    assert.ok(text.includes("CSV 验收"), "CSV 缺少搜索查询");
    assert.ok(text.includes(FIXTURE_REF), "CSV 缺少对象引用");
    assert.ok(text.includes(FIXTURE_FETCH_TEXT), "CSV 缺少本地插件抓取内容");
    assert.ok(text.includes(COLLECTION_NEXT_REF), "CSV 缺少分页 next 链接");
    assert.ok(text.includes("补充核验记录"), "CSV 缺少分页 data.items 内容");
    const xlsx = readFileSync(join(work, "verify.xlsx"));
    const xlsxDigest = createHash("sha256").update(xlsx).digest("hex");
    assert.equal(xlsx.subarray(0, 2).toString("latin1"), "PK", "verify.xlsx 不是 ZIP 工作簿");
    assert.equal(payload.xlsx?.ref, `file@${xlsxDigest}`, "发布引用与 XLSX 摘要不一致");
    assert.equal(payload.xlsx?.version, xlsxDigest, "file 对象版本与 XLSX 摘要不一致");
    assert.deepEqual(payload.totals, { 验收: 131450, 变体: 9900 }, "XLSX 分组汇总不一致");
    assert.deepEqual(payload.counts, { 验收: 2, 变体: 1 }, "XLSX 分组计数不一致");
    assert.equal(payload.collection?.next, COLLECTION_NEXT_REF, "分页 next 链接不一致");
    assert.equal(payload.collection?.prev, COLLECTION_PREV_REF, "分页 prev 链接不一致");
    assert.equal(payload.collection?.items, 1, "分页 data.items 数量不一致");
    console.log(
      `[e2e] CPython ${pythonVersion}: direct search → discover → fuzzy/scoped search → links/fetch → CSV + 分组 XLSX → publish → resolve: ${payload.ref} / ${payload.xlsx.ref}`,
    );
  } finally {
    cleanup();
  }
}

main(process.argv.slice(2)).catch((error) => {
  console.error(`[e2e-installed] ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
