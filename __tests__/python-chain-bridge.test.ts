import { readFileSync } from "node:fs";
import { cwd } from "node:process";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import type { CapabilitySearchResult } from "../src/capabilities/catalog.js";
import type {
  FetchOutcome,
  FetchResolveOutcome,
  FetchService,
} from "../src/fetch/service.js";
import { createPythonBridge } from "../src/python/bridge.js";
import { runPython } from "../src/python/runner.js";
import type { CleanedResult } from "../src/search/clean.js";
import type { SearchService } from "../src/search/service-types.js";

const PYTHON = process.env.PYTHON ?? "python3";

type SeenCall = { method: string; params: Record<string, unknown> };
type LinkRecord = { ref: string; text: string; version?: string };
type Links = Record<string, LinkRecord>;
type PageOutcome = FetchResolveOutcome & {
  data: { title: string; items: Array<Record<string, unknown>> };
  links: Links;
};

function createHarness() {
  const search = vi.fn<SearchService["search"]>(async () => ({
    ok: true,
    text: "",
    results: [],
  }));
  const fetch = vi.fn<FetchService["fetch"]>(async (params) => ({
    ok: true,
    text: `fetched:${params.url}`,
  }));
  const resolve = vi.fn<FetchService["resolve"]>(async (ref, params) => ({
    ok: true,
    ref,
    type: "chain.page",
    data: {},
    ...(params?.version !== undefined ? { version: params.version } : {}),
    text: "",
  }));
  const discover = vi.fn(async () => ({
    page: 1,
    page_size: 10,
    total: 0,
    total_pages: 1,
    results: [] as CapabilitySearchResult["results"],
  }));
  const publish = vi.fn(async () => ({ ref: "file@test" }));
  const bridge = createPythonBridge({ search, fetch, resolve, discover, publish });
  return { search, fetch, resolve, discover, publish, bridge };
}

type Harness = ReturnType<typeof createHarness>;

async function runIn(harness: Harness, code: string) {
  const seen: SeenCall[] = [];
  const result = await runPython({
    executable: PYTHON,
    cwd: cwd(),
    code,
    timeoutMs: 10_000,
    call: async (method, params, signal) => {
      seen.push({ method, params });
      return harness.bridge(method, params, signal);
    },
  });
  return { result, seen };
}

function expectPyOk(
  result: Awaited<ReturnType<typeof runPython>>,
  stdout: string,
): void {
  expect(result, result.stderr).toEqual({ exitCode: 0, stdout, stderr: "" });
}

function pageOutcome(
  ref: string,
  version: string,
  links: Links,
  items: Array<Record<string, unknown>>,
): PageOutcome {
  return {
    ok: true,
    ref,
    type: "chain.page",
    version,
    data: { title: ref, items },
    links,
    text: ref,
  };
}

function createChainHarness(): Harness {
  const harness = createHarness();
  const rootLinks: Links = {
    next: { ref: "chain@page=2", text: "下一页", version: "v2" },
    prev: { ref: "chain@page=0", text: "上一页", version: "v2" },
  };
  const nextLinks: Links = {
    next: { ref: "chain@page=3", text: "下一页", version: "v2" },
    prev: { ref: "chain@root", text: "根页", version: "v2" },
  };
  const rootItems = [
    { ref: "chain@item=1", text: "苹果条目" },
    { ref: "chain@item=2", text: "香蕉条目", version: "v2" },
  ];
  const responses = new Map<string, FetchResolveOutcome>([
    ["chain@root", pageOutcome("chain@root", "v2", rootLinks, rootItems)],
    ["chain@page=2", pageOutcome("chain@page=2", "v2", nextLinks, [])],
    ["chain@page=0", pageOutcome("chain@page=0", "v2", {}, [])],
    [
      "chain@item=1",
      { ok: true, ref: "chain@item=1", type: "chain.item", data: { name: "苹果" }, text: "苹果" },
    ],
    [
      "chain@item=2",
      {
        ok: true,
        ref: "chain@item=2",
        type: "chain.item",
        data: { name: "香蕉" },
        version: "v2",
        text: "香蕉",
      },
    ],
  ]);
  harness.resolve.mockImplementation(
    async (ref) =>
      responses.get(ref) ?? { ok: false, ref, code: "OBJECT_NOT_FOUND", text: "missing" },
  );
  const internal = {
    ref: "chain@hit=1",
    text: "命中结果",
    key: "hit",
    version: "v2",
    score: 0.9,
    range: [0, 3] as [number, number],
    origins: [{ sourceId: "local_sx", rank: 1, ref: "chain@hit=1", engines: ["local_sx"] }],
    internalOnly: "不得透传",
  };
  harness.search.mockResolvedValueOnce({
    ok: true,
    text: "",
    results: [internal as CleanedResult & { internalOnly: string }],
  });
  return harness;
}

describe("Python 真实桥接：fetch/resolve 对象语义", () => {
  it("fetch(target) 保留含 @ 的 http/https URL 并保持普通抓取路径", async () => {
    const harness = createHarness();
    const urls = [
      "https://user:pass@example.com/a@b?email=a@b.com",
      "http://user@example.com/@scope",
      "https://example.com/article#section@top",
    ];
    const code = [
      "from asg import fetch",
      `urls = ${JSON.stringify(urls)}`,
      "for url in urls:",
      "    out = fetch(url)",
      "    assert out['ok'] is True and out['text'] == 'fetched:' + url, out",
      "print('urls_ok')",
    ].join("\n");

    const { result, seen } = await runIn(harness, code);

    expectPyOk(result, "urls_ok\n");
    expect(harness.fetch).toHaveBeenCalledTimes(3);
    expect(harness.resolve).not.toHaveBeenCalled();
    expect(seen).toEqual(urls.map((url) => ({ method: "fetch", params: { url } })));
  });

  it("fetch('ns@addr') 与 fetch(mapping, version=) 复用 resolve 并投影 ref/version", async () => {
    const harness = createHarness();
    const code = [
      "from types import MappingProxyType",
      "from asg import fetch, resolve",
      "out = fetch('chain@item=42', version='v2')",
      "assert out['ok'] is True and out['ref'] == 'chain@item=42', out",
      "assert out['version'] == 'v2', out",
      "nested = fetch('chain@item=a@b')",
      "assert nested['ref'] == 'chain@item=a@b', nested",
      "hit = MappingProxyType({'ref': 'chain@item=1', 'version': 'v1', 'text': '忽略', 'extra': object()})",
      "by_mapping = fetch(hit)",
      "assert by_mapping['ref'] == 'chain@item=1' and by_mapping['version'] == 'v1', by_mapping",
      "explicit = fetch({'ref': 'chain@item=2', 'version': 'v1'}, version='v1')",
      "assert explicit['ref'] == 'chain@item=2' and explicit['version'] == 'v1', explicit",
      "print('fetch_refs_ok')",
    ].join("\n");

    const { result, seen } = await runIn(harness, code);

    expectPyOk(result, "fetch_refs_ok\n");
    expect(harness.fetch).not.toHaveBeenCalled();
    expect(harness.resolve).toHaveBeenCalledTimes(4);
    expect(seen).toEqual([
      { method: "resolve", params: { ref: "chain@item=42", version: "v2" } },
      { method: "resolve", params: { ref: "chain@item=a@b" } },
      { method: "resolve", params: { ref: "chain@item=1", version: "v1" } },
      { method: "resolve", params: { ref: "chain@item=2", version: "v1" } },
    ]);
  });

  it("fetch 与 resolve 对 mapping/显式 version 冲突及空版本一致拒绝且不调用后端", async () => {
    const harness = createHarness();
    const code = [
      "from asg import fetch, resolve",
      "calls = [",
      "    lambda: fetch({'ref': 'chain@item=1', 'version': 'v1'}, version='v2'),",
      "    lambda: resolve({'ref': 'chain@item=1', 'version': 'v1'}, version='v2'),",
      "    lambda: fetch({'ref': 'chain@item=1', 'version': ''}),",
      "    lambda: resolve({'ref': 'chain@item=1', 'version': ''}),",
      "]",
      "for call in calls:",
      "    try:",
      "        call()",
      "    except ValueError:",
      "        pass",
      "    else:",
      "        raise AssertionError('版本冲突或空版本未拒绝')",
      "print('version_guard_ok')",
    ].join("\n");

    const { result, seen } = await runIn(harness, code);

    expectPyOk(result, "version_guard_ok\n");
    expect(seen).toEqual([]);
    expect(harness.resolve).not.toHaveBeenCalled();
    expect(harness.fetch).not.toHaveBeenCalled();
  });

  it("fetch/resolve 的 fuzzy candidates=links 映射按键、text 与 ref 选中原始项", async () => {
    const harness = createHarness();
    const code = [
      "from asg import fetch, resolve",
      "links = {",
      "    'next': {'ref': 'chain@page=3', 'text': '下一页', 'version': 'v3', 'extra': object()},",
      "    'prev': {'ref': 'chain@page=1', 'text': '上一页', 'version': 'v1'},",
      "    'self': {'ref': 'chain@page=2', 'text': '当前页'},",
      "}",
      "results = [",
      "    fetch('next', match='fuzzy', candidates=links),",
      "    resolve('上一页', match='fuzzy', candidates=links),",
      "    fetch('chain@page=3', match='fuzzy', candidates=links),",
      "    resolve('chain@page=1', match='fuzzy', candidates=links),",
      "    fetch('下一页', match='fuzzy', candidates=links),",
      "]",
      "text = '|'.join(str(item['ref']) + ':' + str(item.get('version', '-')) for item in results)",
      "print(text)",
    ].join("\n");

    const { result, seen } = await runIn(harness, code);

    expectPyOk(result, "chain@page=3:v3|chain@page=1:v1|chain@page=3:v3|chain@page=1:v1|chain@page=3:v3\n");
    expect(harness.fetch).not.toHaveBeenCalled();
    expect(seen).toEqual([
      { method: "resolve", params: { ref: "chain@page=3", version: "v3" } },
      { method: "resolve", params: { ref: "chain@page=1", version: "v1" } },
      { method: "resolve", params: { ref: "chain@page=3", version: "v3" } },
      { method: "resolve", params: { ref: "chain@page=1", version: "v1" } },
      { method: "resolve", params: { ref: "chain@page=3", version: "v3" } },
    ]);
  });

  it("fuzzy candidates 映射的键与记录 text 同分、或重复 text 时拒绝歧义", async () => {
    const harness = createHarness();
    const code = [
      "from asg import fetch, resolve",
      "links = {",
      "    'next': {'ref': 'chain@page=3', 'text': '下一页'},",
      "    'prev': {'ref': 'chain@page=1', 'text': '上一页'},",
      "}",
      "assert resolve('下一页', match='fuzzy', candidates=links)['ref'] == 'chain@page=3'",
      "same_text = {",
      "    'next': {'ref': 'chain@a', 'text': '同名'},",
      "    'prev': {'ref': 'chain@b', 'text': '同名'},",
      "}",
      "cross = {",
      "    'next': {'ref': 'chain@c', 'text': '其他'},",
      "    '其他': {'ref': 'chain@d', 'text': 'next'},",
      "}",
      "for fn in (fetch, resolve):",
      "    for word, candidates in (('同名', same_text), ('next', cross), ('任意', {})):",
      "        try:",
      "            fn(word, match='fuzzy', candidates=candidates)",
      "        except ValueError:",
      "            pass",
      "        else:",
      "            raise AssertionError((word, candidates))",
      "print('links_ambiguity_ok')",
    ].join("\n");

    const { result, seen } = await runIn(harness, code);

    expectPyOk(result, "links_ambiguity_ok\n");
    expect(seen).toEqual([
      { method: "resolve", params: { ref: "chain@page=3" } },
    ]);
  });

  it("fuzzy candidates=data.items 时同时按 text 与 ref 匹配并拒绝重复歧义", async () => {
    const harness = createHarness();
    const code = [
      "from asg import fetch, resolve",
      "items = [",
      "    {'ref': 'chain@item=1', 'text': '条目甲'},",
      "    {'ref': 'chain@item=2', 'text': 'Entry B'},",
      "    {'ref': 'chain@item=3', 'text': 'Gamma'},",
      "]",
      "a = resolve('条目甲', match='fuzzy', candidates=items)",
      "b = resolve('ｃｈａｉｎ＠ｉｔｅｍ＝２', match='fuzzy', candidates=items)",
      "c = fetch('chain@item=3 ', match='fuzzy', candidates=items)",
      "assert [a['ref'], b['ref'], c['ref']] == ['chain@item=1', 'chain@item=2', 'chain@item=3'], (a, b, c)",
      "dupes = [",
      "    {'ref': 'chain@dup=1', 'text': '同名'},",
      "    {'ref': 'chain@dup=2', 'text': '同名'},",
      "]",
      "for fn in (fetch, resolve):",
      "    try:",
      "        fn('同名', match='fuzzy', candidates=dupes)",
      "    except ValueError:",
      "        pass",
      "    else:",
      "        raise AssertionError('重复 text 歧义未拒绝')",
      "print('items_fuzzy_ok')",
    ].join("\n");

    const { result, seen } = await runIn(harness, code);

    expectPyOk(result, "items_fuzzy_ok\n");
    expect(seen).toEqual([
      { method: "resolve", params: { ref: "chain@item=1" } },
      { method: "resolve", params: { ref: "chain@item=2" } },
      { method: "resolve", params: { ref: "chain@item=3" } },
    ]);
  });
});

describe("Python 真实桥接：fetch 公开参数 target", () => {
  it("位置/关键字 target、对象引用、web@ 与候选 Mapping 保持原路由", async () => {
    const harness = createHarness();
    const code = [
      "from asg import fetch",
      "rows = [{'ref': 'book@789', 'text': '候选', 'version': 'v1'}]",
      "a = fetch('https://example.com/a')",
      "b = fetch(target='https://example.com/b')",
      "c = fetch('book@123')",
      "d = fetch(target='book@123')",
      "e = fetch(rows[0])",
      "f = fetch('web@https://example.org/')",
      "assert a['ok'] and b['ok'], (a, b)",
      "assert [c['ref'], d['ref'], e['ref'], f['ref']] == [",
      "    'book@123', 'book@123', 'book@789', 'web@https://example.org/'",
      "], (c, d, e, f)",
      "print('target_routing_ok')",
    ].join("\n");

    const { result, seen } = await runIn(harness, code);

    expectPyOk(result, "target_routing_ok\n");
    expect(harness.fetch).toHaveBeenCalledTimes(2);
    expect(seen).toEqual([
      { method: "fetch", params: { url: "https://example.com/a" } },
      { method: "fetch", params: { url: "https://example.com/b" } },
      { method: "resolve", params: { ref: "book@123" } },
      { method: "resolve", params: { ref: "book@123" } },
      { method: "resolve", params: { ref: "book@789", version: "v1" } },
      { method: "resolve", params: { ref: "web@https://example.org/" } },
    ]);
  });

  it("旧 url= 关键字不保留别名且不调用宿主", async () => {
    const harness = createHarness();
    const code = [
      "from asg import fetch",
      "calls = [",
      "    lambda: fetch(url='https://example.com/a'),",
      "    lambda: fetch('https://example.com/a', url='https://example.com/b'),",
      "    lambda: fetch('book@123', url='book@456'),",
      "]",
      "for call in calls:",
      "    try:",
      "        call()",
      "    except TypeError:",
      "        pass",
      "    else:",
      "        raise AssertionError('旧 url 别名未拒绝')",
      "print('url_alias_rejected')",
    ].join("\n");

    const { result, seen } = await runIn(harness, code);

    expectPyOk(result, "url_alias_rejected\n");
    expect(seen).toEqual([]);
    expect(harness.fetch).not.toHaveBeenCalled();
    expect(harness.resolve).not.toHaveBeenCalled();
  });

  it("help(fetch) 与 docs/python.md 展示 target 用法并注明旧 url 无别名", async () => {
    const harness = createHarness();
    const { result, seen } = await runIn(harness, [
      "import contextlib, io",
      "from asg import fetch",
      "buf = io.StringIO()",
      "with contextlib.redirect_stdout(buf):",
      "    help(fetch)",
      "text = buf.getvalue()",
      "for word in ('target', 'book@123', 'web@', 'rows[0]', '不保留别名'):",
      "    assert word in text, (word, text)",
      "print('help_target_ok')",
    ].join("\n"));

    expectPyOk(result, "help_target_ok\n");
    expect(seen).toEqual([]);
    const docs = readFileSync(fileURLToPath(new URL("../docs/python.md", import.meta.url)), "utf8");
    expect(docs).toContain("### `fetch(target, *, offset=0, max_chars=None, render=None, **kwargs)`");
    for (const word of ["`target=`", "旧 `url=` 不保留别名", "fetch(rows[0])", "book@123"]) {
      expect(docs).toContain(word);
    }
  });

  it("普通 URL 的 render 经真实桥接透传，对象引用拒绝 render 覆盖", async () => {
    const harness = createHarness();
    const code = [
      "from asg import fetch",
      "out = fetch('https://example.com/a', render='never', max_chars=10)",
      "assert out['ok'] is True, out",
      "attempts = [",
      "    lambda: fetch('book@123', render='never'),",
      "    lambda: fetch('web@https://example.org/a', render='always'),",
      "    lambda: fetch({'ref': 'web@https://example.org/b'}, render='auto'),",
      "]",
      "for call in attempts:",
      "    try:",
      "        call()",
      "    except ValueError as exc:",
      "        assert 'render' in str(exc), exc",
      "    else:",
      "        raise AssertionError('对象引用未拒绝 render')",
      "print('render_bridge_ok')",
    ].join("\n");

    const { result, seen } = await runIn(harness, code);

    expectPyOk(result, "render_bridge_ok\n");
    expect(harness.fetch).toHaveBeenCalledTimes(1);
    expect(harness.resolve).not.toHaveBeenCalled();
    expect(seen).toEqual([
      {
        method: "fetch",
        params: { url: "https://example.com/a", render: "never", max_chars: 10 },
      },
    ]);
  });
});

describe("Python 真实桥接：web@ 内置语义与续读字段", () => {
  it("fetch(web@, offset/max_chars) 与 web@ 映射仍走 resolve 并透传实际来源和续读字段", async () => {
    const harness = createHarness();
    const webOutcome: FetchResolveOutcome & Record<string, unknown> = {
      ok: true,
      ref: "web@https://example.org/article",
      type: "web.page",
      version: "v2",
      source: "builtin:web",
      url: "https://example.org/article",
      offset: 650,
      next_offset: 1300,
      truncated: true,
      data: { title: "标题", items: [{ ref: "book@123" }] },
      text: "第二段正文",
    };
    harness.resolve
      .mockResolvedValueOnce(webOutcome)
      .mockResolvedValueOnce({ ...webOutcome, next_offset: null, truncated: false, offset: 1300 } as FetchResolveOutcome)
      .mockResolvedValueOnce({ ...webOutcome, offset: 0 } as FetchResolveOutcome);
    const code = [
      "from asg import fetch, resolve",
      "first = fetch('web@https://example.org/article', offset=650, max_chars=650)",
      "assert first['source'] == 'builtin:web' and first['url'] == 'https://example.org/article', first",
      "assert first['offset'] == 650 and first['next_offset'] == 1300 and first['truncated'] is True, first",
      "assert first['data'] == {'title': '标题', 'items': [{'ref': 'book@123'}]}, first",
      "second = fetch({'ref': 'web@https://example.org/article', 'version': 'v2', 'text': '忽略'}, max_chars=650)",
      "assert second['next_offset'] is None and second['truncated'] is False, second",
      "direct = resolve('web@https://example.org/article', offset=0, max_chars=650)",
      "assert direct['source'] == 'builtin:web' and direct['offset'] == 0, direct",
      "print('web_fields_ok')",
    ].join("\n");

    const { result, seen } = await runIn(harness, code);

    expectPyOk(result, "web_fields_ok\n");
    expect(harness.fetch).not.toHaveBeenCalled();
    expect(harness.resolve).toHaveBeenCalledTimes(3);
    expect(seen).toEqual([
      {
        method: "resolve",
        params: { ref: "web@https://example.org/article", offset: 650, max_chars: 650 },
      },
      {
        method: "resolve",
        params: {
          ref: "web@https://example.org/article",
          version: "v2",
          max_chars: 650,
        },
      },
      {
        method: "resolve",
        params: { ref: "web@https://example.org/article", offset: 0, max_chars: 650 },
      },
    ]);
  });

  it("web@ 拒绝 source 覆盖，其他适配器对象保持原结果", async () => {
    const harness = createHarness();
    const code = [
      "from asg import fetch",
      "sources = ['builtin:web', 'native:tavily', 'example-fetch']",
      "for ref in ('web@https://example.org/a', {'ref': 'web@https://example.org/b'}):",
      "    for source in sources:",
      "        try:",
      "            fetch(ref, source=source)",
      "        except ValueError as exc:",
      "            assert 'source' in str(exc), exc",
      "        else:",
      "            raise AssertionError('web@ 未拒绝 source 覆盖')",
      "book = fetch('book@123')",
      "assert book['ref'] == 'book@123' and 'source' not in book, book",
      "print('web_source_guard_ok')",
    ].join("\n");

    const { result, seen } = await runIn(harness, code);

    expectPyOk(result, "web_source_guard_ok\n");
    expect(harness.fetch).not.toHaveBeenCalled();
    expect(seen).toEqual([{ method: "resolve", params: { ref: "book@123" } }]);
  });

  it("help(fetch)/help(resolve) 与 docs 标明 web@ 直达内置、普通 URL 自动选源并公开 source", async () => {
    const harness = createHarness();
    const { result, seen } = await runIn(harness, [
      "import contextlib, io",
      "from asg import fetch, resolve",
      "buf = io.StringIO()",
      "with contextlib.redirect_stdout(buf):",
      "    help(fetch)",
      "    help(resolve)",
      "text = buf.getvalue()",
      "for word in ('web@', '内置 Web', 'source', '自动', 'resolve', 'offset', 'max_chars'):",
      "    assert word in text, (word, text)",
      "assert 'web@https://example.com/article' in text, text",
      "assert 'text\"][:500]' in text, text",
      "print('help_web_ok')",
    ].join("\n"));

    expectPyOk(result, "help_web_ok\n");
    expect(seen).toEqual([]);
    const docs = readFileSync(fileURLToPath(new URL("../docs/python.md", import.meta.url)), "utf8");
    for (const word of [
      "web@",
      "内置 Web",
      "公开实际",
      "next_offset",
      "不重复携带",
      "其余结构化字段保留",
      "text\"][:500]",
      "其他适配器对象",
      "render",
    ]) {
      expect(docs).toContain(word);
    }
  });
});

describe("Python 真实桥接：search scope 与链路组合", () => {
  it("search(scope=ref 字符串或 Mapping) 仅投影 ref/version 并透传正式 search", async () => {
    const harness = createHarness();
    const code = [
      "from types import MappingProxyType",
      "from asg import search",
      "a = search('页内检索', scope='chain@root')",
      "b = search('页内检索', scope={",
      "    'ref': 'chain@root', 'version': 'v2',",
      "    'text': '忽略', 'data': {'items': [1]}, 'links': {'next': object()}, 'extra': object(),",
      "})",
      "c = search('页内检索', scope=MappingProxyType({'ref': 'chain@root', 'version': 'v3'}))",
      "assert a == b == c == [], (a, b, c)",
      "print('scope_forward_ok')",
    ].join("\n");

    const { result, seen } = await runIn(harness, code);

    expectPyOk(result, "scope_forward_ok\n");
    expect(seen).toEqual([
      { method: "search", params: { query: "页内检索", scope: { ref: "chain@root" } } },
      {
        method: "search",
        params: { query: "页内检索", scope: { ref: "chain@root", version: "v2" } },
      },
      {
        method: "search",
        params: { query: "页内检索", scope: { ref: "chain@root", version: "v3" } },
      },
    ]);
    expect(harness.search).toHaveBeenCalledTimes(3);
    expect(harness.search).toHaveBeenNthCalledWith(1, {
      query: "页内检索",
      scope: { ref: "chain@root" },
      signal: expect.any(AbortSignal),
    });
    expect(harness.search).toHaveBeenNthCalledWith(2, {
      query: "页内检索",
      scope: { ref: "chain@root", version: "v2" },
      signal: expect.any(AbortSignal),
    });
    expect(harness.search).toHaveBeenNthCalledWith(3, {
      query: "页内检索",
      scope: { ref: "chain@root", version: "v3" },
      signal: expect.any(AbortSignal),
    });
  });

  it("search scope 拒绝空白、错误类型、空 ref/version 且不调用宿主", async () => {
    const harness = createHarness();
    const code = [
      "from asg import search",
      "bad = [",
      "    '', '   ', None, 123, [], {},",
      "    {'ref': ''}, {'ref': '   '}, {'ref': None}, {'ref': 123},",
      "    {'version': 'v1'},",
      "    {'ref': 'chain@root', 'version': ''},",
      "    {'ref': 'chain@root', 'version': '  '},",
      "    {'ref': 'chain@root', 'version': None},",
      "    {'ref': 'chain@root', 'version': 2},",
      "]",
      "for value in bad:",
      "    try:",
      "        search('q', scope=value)",
      "    except (ValueError, TypeError, RuntimeError):",
      "        pass",
      "    else:",
      "        raise AssertionError(value)",
      "print('scope_invalid_ok')",
    ].join("\n");

    const { result, seen } = await runIn(harness, code);

    expectPyOk(result, "scope_invalid_ok\n");
    expect(seen).toEqual([]);
    expect(harness.search).not.toHaveBeenCalled();
  });

  it("links 与 data.items、links.next/prev 组合可完成 resolve→scope search→链式寻址", async () => {
    const harness = createChainHarness();
    const code = [
      "from asg import fetch, resolve, search",
      "page = resolve({'ref': 'chain@root', 'version': 'v2', 'text': '忽略', 'extra': object()})",
      "assert page['data']['items'][0]['text'] == '苹果条目', page",
      "assert page['links']['next']['ref'] == 'chain@page=2', page",
      "assert page['links']['prev']['ref'] == 'chain@page=0', page",
      "hits = search('页内检索', scope=page)",
      "assert len(hits) == 1 and hits[0]['ref'] == 'chain@hit=1', hits",
      "assert hits[0]['range'] == [0, 3] and 'internalOnly' not in hits[0], hits",
      "next_page = fetch('下一页', match='fuzzy', candidates=page['links'])",
      "assert next_page['ref'] == 'chain@page=2', next_page",
      "assert next_page['links']['prev']['ref'] == 'chain@root', next_page",
      "prev_page = resolve('prev', match='fuzzy', candidates=page['links'])",
      "assert prev_page['ref'] == 'chain@page=0', prev_page",
      "apple = fetch('苹果条目', match='fuzzy', candidates=page['data']['items'])",
      "assert apple['ref'] == 'chain@item=1', apple",
      "banana = resolve('chain@item=2', match='fuzzy', candidates=page['data']['items'])",
      "assert banana['ref'] == 'chain@item=2' and banana['version'] == 'v2', banana",
      "print('chain_ok')",
    ].join("\n");

    const { result, seen } = await runIn(harness, code);

    expectPyOk(result, "chain_ok\n");
    expect(harness.fetch).not.toHaveBeenCalled();
    expect(seen).toEqual([
      { method: "resolve", params: { ref: "chain@root", version: "v2" } },
      {
        method: "search",
        params: { query: "页内检索", scope: { ref: "chain@root", version: "v2" } },
      },
      { method: "resolve", params: { ref: "chain@page=2", version: "v2" } },
      { method: "resolve", params: { ref: "chain@page=0", version: "v2" } },
      { method: "resolve", params: { ref: "chain@item=1" } },
      { method: "resolve", params: { ref: "chain@item=2", version: "v2" } },
    ]);
  });
});
