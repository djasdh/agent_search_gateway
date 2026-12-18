import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { extensionsDir } from "../../src/extensions/loader.js";
import type { Settings } from "../../src/settings/index.js";
import { makeSettings } from "./settings.js";

type SearchRouting = Settings["search"]["routing"];
type CategoryPolicy = SearchRouting["categories"][string];

export interface IndexSettingsOptions {
  root: string;
  embeddingUrl: string;
  embeddingEnabled?: boolean;
  pluginIndex?: boolean;
  ids?: readonly string[];
  accounts?: Readonly<Record<string, string>>;
}

function routingFor(ids: readonly string[]): SearchRouting {
  const categories: Record<string, CategoryPolicy> = {};
  for (const id of ids) {
    const sourceId = `gateway.search:${id}`;
    categories[id] = {
      mode: "auto", resident: [], rotating: [sourceId],
      fallback: [], exclude: [], order: [sourceId], fanout: 1,
    };
  }
  return { default_role: "rotating", searxng_role: "exclude", categories };
}

/** 索引夹具共用的网关设置：受控 embedding、显式索引开关与按插件类别的路由。 */
export function makeIndexFixtureSettings(options: IndexSettingsOptions): Settings {
  const accounts = options.accounts ?? {};
  const extensions = Object.fromEntries(
    Object.entries(accounts).map(([id, account]) => [id, { storage_account: account }]),
  );
  return makeSettings({
    ad_filter: { enabled: false, level: "off" },
    browser: { enabled: false },
    flaresolverr: { enabled: false },
    searxng: { url: "http://127.0.0.1:1", timeout_ms: 200 },
    fetch: {
      timeout_ms: 2000, max_bytes: 65536, block_private_ips: false,
      download_dir: join(options.root, "downloads"),
    },
    embedding: {
      enabled: options.embeddingEnabled ?? true, provider: "openai",
      base_url: options.embeddingUrl, model: "index-embed", dim: 0,
      timeout_ms: 2000, batch_size: 32, concurrency: 2, max_input_chars: 2000,
    },
    rerank: { enabled: true, engine_boost: {} },
    plugin_cache: { enabled: true, max_bytes: 1 << 20, max_entries: 100 },
    plugin_index: { enabled: options.pluginIndex ?? true },
    search: {
      max_results: 10, max_result_chars: 4000, request_timeout_ms: 2000,
      routing: routingFor(options.ids ?? []),
    },
    extensions,
  });
}

/** 安装一个真实的 V2 虚构插件：声明 cache/index 与对象，入口按查询命令显式操作索引。 */
export function writeIndexPlugin(root: string, id: string): void {
  const dir = join(extensionsDir(root), id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "asg-extension.json"), JSON.stringify({
    id,
    name: `Index Probe ${id}`,
    version: "1.0.0",
    api_version: 2,
    provides: ["search"],
    entry: "index.mjs",
    search_engines: [{ id: `gateway.search:${id}`, name: id }],
    services: ["cache", "index"],
    objects: [{ type: "collection", schema: { type: "object" } }],
  }), "utf8");
  writeFileSync(join(dir, "index.mjs"), pluginSource(id), "utf8");
}

function pluginSource(id: string): string {
  const ref = `${id}@collection=42`;
  const initial = {
    ref,
    key: "collection=42",
    version: "v7",
    text: "第一条\r\n第二条上半段\r\n第二条下半段\r\n第三条",
    ranges: [[0, 0], [1, 2], [3, 3]],
  };
  const updated = {
    ref,
    key: "collection=42",
    version: "v8",
    text: "新版甲\n新版乙",
    ranges: [[0, 0], [1, 1]],
  };
  return [
    `const PLUGIN_ID = ${JSON.stringify(id)};`,
    `const REF = ${JSON.stringify(ref)};`,
    `const RESULT_REF = PLUGIN_ID + "@doc=probe";`,
    `const INITIAL = ${JSON.stringify(initial)};`,
    `const UPDATED = ${JSON.stringify(updated)};`,
    "let plainCalls = 0;",
    "function json(value) { return { ok: true, latencyMs: 0, results: [{ ref: RESULT_REF, text: 'RESULT:' + JSON.stringify(value) }] }; }",
    "function empty() { return { ok: true, latencyMs: 0, results: [] }; }",
    "function mappedHits(hits) {",
    "  return hits.map((hit) => {",
    "    const { similarity, ...rest } = hit;",
    "    return { ...rest, score: similarity };",
    "  });",
    "}",
    "function rerankPage() {",
    "  return {",
    "    ok: true, latencyMs: 0,",
    "    results: [",
    "      { ref: PLUGIN_ID + '@doc=a', text: 'alpha' },",
    "      { ref: PLUGIN_ID + '@doc=b', text: 'beta' },",
    "    ],",
    "  };",
    "}",
    "async function indexCommand(query, ctx) {",
    "  if (query === 'seed') { await ctx.index.put(INITIAL); return empty(); }",
    "  if (query === 'seed-again') { await ctx.index.put({ ...INITIAL }); return empty(); }",
    "  if (query === 'update') { await ctx.index.put(UPDATED); return empty(); }",
    "  if (query === 'delete') { await ctx.index.delete('collection=42'); return empty(); }",
    "  if (query.startsWith('find:')) {",
    "    return json({ hits: await ctx.index.search(query.slice(5), 5) });",
    "  }",
    "  if (query.startsWith('hits:')) {",
    "    return { ok: true, latencyMs: 0, results: mappedHits(await ctx.index.search(query.slice(5), 1)) };",
    "  }",
    "  return json({ unknown: query });",
    "}",
    "async function cacheCommand(ctx) {",
    "  const value = ctx.cache",
    "    ? await ctx.cache.remember('cache-key', 60000, () => 'cache-ok')",
    "    : 'no-cache';",
    "  return json({ cache: value, cachePresent: Boolean(ctx.cache) });",
    "}",
    "async function search(query, options, ctx) {",
    "  if (query === 'plain') {",
    "    plainCalls += 1;",
    "    return json({ plainCalls, hasIndex: Boolean(ctx.index), hasCache: Boolean(ctx.cache) });",
    "  }",
    "  if (query === 'services') return json({ index: Boolean(ctx.index), cache: Boolean(ctx.cache) });",
    "  if (query === 'beta') return rerankPage();",
    "  if (query === 'cache-probe') return cacheCommand(ctx);",
    "  if (!ctx.index) {",
    "    return { ok: false, latencyMs: 0, error: { kind: 'api', message: 'INDEX_UNAVAILABLE' } };",
    "  }",
    "  return indexCommand(query, ctx);",
    "}",
    "export const engine = {",
    "  id: 'gateway.search:' + PLUGIN_ID,",
    "  group: 'gateway.search',",
    "  name: PLUGIN_ID,",
    "  kind: 'gateway',",
    "  displayName: PLUGIN_ID,",
    "  capabilities: () => [{ category: PLUGIN_ID, own: true, requiresQuery: true }],",
    "  available: () => true,",
    "  enabled: () => true,",
    "  runtime: { kind: 'search', search },",
    "};",
    "async function resolve(address, options, ctx) {",
    "  if (address === 'collection=42') {",
    "    return {",
    "      type: 'collection',",
    "      data: {",
    "        address, version: 'v7', requested: options.version ?? null,",
    "        lines: ['第一条', '第二条上半段', '第二条下半段', '第三条'],",
    "      },",
    "      version: 'v7',",
    "    };",
    "  }",
    "  throw Object.assign(new Error('对象不存在'), { code: 'OBJECT_NOT_FOUND' });",
    "}",
    "export { resolve };",
    "",
  ].join("\n");
}
