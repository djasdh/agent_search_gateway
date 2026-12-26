import { afterEach, describe, expect, it, vi } from "vitest";
import { searchCapabilityCatalog } from "../src/capabilities/tool.js";
import { createGatewayPythonBridge } from "../src/python/bridge.js";
import { sourcePolicy } from "../src/sources/policy.js";
import { createSourceState, type SourceState } from "../src/sources/state.js";
import { defaultSecrets, defaultSettings } from "../src/settings/index.js";
import type { FetchProvider } from "../src/fetch/plugins/types.js";
import type { ObjectPlugin } from "../src/extensions/objects.js";
import * as engineRegistry from "../src/engines/registry.js";
import type { EngineProvider } from "../src/engines/provider.js";
import { createSilentLogger } from "./helpers/logger.js";

const states: SourceState[] = [];
const ENV_KEYS = ["TAVILY_API_KEY", "FIRECRAWL_API_KEY"] as const;
const savedEnv = new Map<string, string | undefined>();

function newState(now?: () => number): SourceState {
  const state = createSourceState(now ? { now } : {});
  states.push(state);
  return state;
}

for (const key of ENV_KEYS) {
  savedEnv.set(key, process.env[key]);
  delete process.env[key];
}

afterEach(() => {
  for (const state of states.splice(0)) state.close();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    const value = savedEnv.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

const logger = createSilentLogger();

type CapabilityRow = {
  tool: string;
  sourceId: string;
  displayName: string;
  available: boolean;
  capability: Record<string, unknown>;
};

describe("本地能力发现：原生商业源与共享状态可用性", () => {
  it("对象别名在本地检索前脱敏并清洗控制字符，不调用 resolve", async () => {
    const secrets = defaultSecrets();
    const secret = "private-alias-secret";
    secrets.extensions = { notes: { cookie: secret } };
    const plugin: ObjectPlugin = {
      pluginId: "notes",
      objects: [{ type: "note", schema: {}, aliases: ["手写\t记录", secret], ref_syntax: "notes@note=<id>" }],
      resolve: vi.fn(),
    };
    const lookup = (query: string) => searchCapabilityCatalog({
      settings: defaultSettings(), secrets, logger, query, match: "exact", tool: "object",
      objectPlugins: new Map([[plugin.pluginId, plugin]]),
    });
    const found = await lookup("手写 记录");
    expect(found.structuredContent.results[0]).toMatchObject({
      capability: { type: "note", aliases: ["手写 记录", "[REDACTED]"] },
    });
    expect((await lookup(secret)).structuredContent.total).toBe(0);
    expect(found.text).toContain("notes@note=<id>");
    expect(plugin.resolve).not.toHaveBeenCalled();
  });

  it("隐藏禁用的原生商业搜索/抓取源，保留 builtin:web、插件、对象与旧非商业元数据", async () => {
    const settings = defaultSettings();
    const secrets = defaultSecrets();
    const legacy: EngineProvider = {
      id: "gateway.search:legacy",
      group: "gateway.search",
      name: "legacy",
      kind: "gateway",
      displayName: "旧非商业源",
      capabilities: () => [{ category: "general", description: "旧非商业能力" }],
      enabled: () => false,
      available: () => true,
    };
    vi.spyOn(engineRegistry, "allProviders").mockReturnValue([legacy]);
    const disabledFetch: FetchProvider = {
      id: "fetch:disabled",
      platform: "fixture",
      displayName: "禁用的平台插件",
      capabilities: [{ name: "page" }],
      enabled: () => false,
      available: () => false,
      match: () => false,
      fetch: async () => ({ ok: false }),
    };
    const objectPlugins = new Map<string, ObjectPlugin>([
      [
        "obj",
        {
          pluginId: "obj",
          displayName: "对象插件",
          available: true,
          objects: [{ type: "note", searchable: true }],
        } as unknown as ObjectPlugin,
      ],
    ]);
    const result = await searchCapabilityCatalog({
      settings,
      secrets,
      logger,
      sourceState: newState(),
      fetchProviders: [disabledFetch],
      objectPlugins,
    });
    const rows = result.structuredContent.results as CapabilityRow[];
    expect(rows.some((row) => row.sourceId === "gateway.search:legacy")).toBe(true);
    expect(rows.some((row) => row.sourceId === "builtin:web" && row.tool === "fetch")).toBe(true);
    expect(rows.some((row) => row.sourceId === "fetch:disabled")).toBe(true);
    expect(rows.some((row) => row.tool === "object" && row.sourceId === "obj")).toBe(true);
    expect(rows.some((row) => row.sourceId === "native:tavily")).toBe(false);
    expect(rows.some((row) => row.sourceId === "native:firecrawl")).toBe(false);
    expect(rows.some((row) => row.sourceId === "gateway.search:tavily")).toBe(false);
    expect(rows.some((row) => row.sourceId === "gateway.search:exa")).toBe(false);
  });

  it("已启用的原生抓取源展示普通网页正文能力，可用性结合凭据与配额/冷却状态，且不发请求/不推进游标", async () => {
    const now = 1_000_000;
    const settings = defaultSettings();
    const secrets = defaultSecrets();
    settings.fetch.tavily.enabled = true;
    settings.fetch.firecrawl.enabled = true;
    settings.fetch.firecrawl.quota = { limit: 0 };
    secrets.search.tavily.api_key = "tvly-test-secret";

    const state = newState(() => now);
    const orderSpy = vi.spyOn(state, "order");
    const reserveSpy = vi.spyOn(state, "reserve");
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const result = await searchCapabilityCatalog({
      settings,
      secrets,
      logger,
      sourceState: state,
      tool: "fetch",
      limit: 50,
    });
    const rows = result.structuredContent.results as CapabilityRow[];

    const tavilyRow = rows.find((row) => row.sourceId === "native:tavily");
    expect(tavilyRow).toMatchObject({ available: true });
    expect(tavilyRow?.capability).toMatchObject({
      name: "html",
      description: "提取普通网页正文并转换为 Markdown",
    });
    expect(tavilyRow?.capability.aliases).toContain("普通网页正文");

    const firecrawlRow = rows.find((row) => row.sourceId === "native:firecrawl");
    expect(firecrawlRow).toMatchObject({ available: false });
    expect(rows.some((row) => row.sourceId === "builtin:web")).toBe(true);

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(orderSpy).not.toHaveBeenCalled();
    expect(reserveSpy).not.toHaveBeenCalled();

    // 凭据缺失时即使启用也显示 available=false；额度耗尽/冷却同样不可用。
    const settingsNoKey = defaultSettings();
    settingsNoKey.fetch.tavily.enabled = true;
    const noKey = await searchCapabilityCatalog({
      settings: settingsNoKey,
      secrets: defaultSecrets(),
      logger,
      sourceState: state,
      tool: "fetch",
      limit: 50,
    });
    expect(
      (noKey.structuredContent.results as CapabilityRow[]).find(
        (row) => row.sourceId === "native:tavily",
      )?.available,
    ).toBe(false);

    const blockedSettings = defaultSettings();
    blockedSettings.fetch.tavily.enabled = true;
    const blockedSecrets = defaultSecrets();
    blockedSecrets.search.tavily.api_key = "tvly-test-secret";
    const blockedState = newState(() => now);
    const policy = sourcePolicy(blockedSettings, blockedSecrets, "fetch", "native:tavily");
    const settle = blockedState.reserve(policy);
    expect(settle).toBeDefined();
    settle?.({ exhausted: true, retryAfterMs: 5000 });
    const blocked = await searchCapabilityCatalog({
      settings: blockedSettings,
      secrets: blockedSecrets,
      logger,
      sourceState: blockedState,
      tool: "fetch",
      limit: 50,
    });
    expect(
      (blocked.structuredContent.results as CapabilityRow[]).find(
        (row) => row.sourceId === "native:tavily",
      )?.available,
    ).toBe(false);
  });

  it("原生商业搜索仅在启用后出现，并结合作凭据与共享状态判可用", async () => {
    const settings = defaultSettings();
    const secrets = defaultSecrets();
    settings.search.exa.enabled = true;
    settings.search.tavily.enabled = true;
    settings.search.tavily.quota = { limit: 0 };
    secrets.search.exa.api_key = "exa-secret";
    secrets.search.tavily.api_key = "tavily-secret";
    const state = newState();

    const result = await searchCapabilityCatalog({
      settings,
      secrets,
      logger,
      sourceState: state,
      tool: "search",
      limit: 50,
    });
    const rows = result.structuredContent.results as CapabilityRow[];
    expect(rows.find((row) => row.sourceId === "gateway.search:exa")).toMatchObject({
      tool: "search",
      available: true,
    });
    expect(rows.find((row) => row.sourceId === "gateway.search:tavily")).toMatchObject({
      tool: "search",
      available: false,
    });
    expect(rows.some((row) => row.sourceId === "gateway.search:firecrawl")).toBe(false);
    expect(rows.some((row) => row.sourceId === "gateway.search:zhihu")).toBe(false);
    expect(rows.some((row) => row.sourceId === "gateway.upstream:deepseek")).toBe(false);
  });

  it("Python discover 只在显式启用时使用共享向量服务，精确请求保持本地", async () => {
    const settings = defaultSettings();
    settings.embedding.enabled = true;
    const embed = vi.fn(async (texts: string[]) => ({
      ok: true as const, dim: 2, vectors: texts.map(() => new Float32Array([1, 0])),
    }));
    const plugin: ObjectPlugin = {
      pluginId: "photos", objects: [{ type: "album", schema: {}, description: "相册" }], resolve: vi.fn(),
    };
    const bridge = createGatewayPythonBridge({
      settings, secrets: defaultSecrets(), logger, cwd: process.cwd(),
      services: {
        semantic: { provider: { name: "fake", model: "mock", embed, probe: vi.fn(), dim: vi.fn() } },
        searchService: { search: vi.fn() }, fetchService: { fetch: vi.fn(), resolve: vi.fn() },
        fetchStore: {} as never, extensions: { registry: { list: () => [] }, objects: new Map([[plugin.pluginId, plugin]]), adapters: {} as never },
      },
    });
    const lookup = (query: string) => bridge("discover", { query, tool: "object" }, new AbortController().signal);
    expect(await lookup("影集")).toMatchObject({ total: 0, results: [] });
    settings.embedding.discovery = true;
    expect(await lookup("photos:album")).toMatchObject({ total: 1, results: [{ sourceId: "photos" }] });
    expect(embed).not.toHaveBeenCalled();
    expect(await lookup("影集")).toMatchObject({ total: 1, results: [{ sourceId: "photos" }] });
    expect(embed).toHaveBeenCalledTimes(2);
    expect(plugin.resolve).not.toHaveBeenCalled();
  });

  it("Python 桥接的本地 discover 复用注入的 SourceState 与原生抓取目录", async () => {
    const settings = defaultSettings();
    const secrets = defaultSecrets();
    settings.fetch.tavily.enabled = true;
    settings.fetch.firecrawl.enabled = true;
    secrets.search.tavily.api_key = "tvly-test-secret";
    secrets.search.firecrawl.api_key = "fc-test-secret";
    const state = newState(() => 1_000_000);
    const policy = sourcePolicy(settings, secrets, "fetch", "native:tavily");
    const settle = state.reserve(policy);
    settle?.({ exhausted: true, retryAfterMs: 60_000 });

    const bridge = createGatewayPythonBridge({
      settings,
      secrets,
      logger,
      cwd: process.cwd(),
      services: {
        searchService: { search: async () => ({ ok: false, text: "" }) },
        fetchService: {
          fetch: async () => ({ ok: false, text: "" }),
          resolve: async () => ({ ok: false, text: "", ref: "" }),
        },
        fetchStore: {} as never,
        extensions: {
          registry: { list: () => [] },
          objects: new Map(),
          adapters: {} as never,
        },
        sourceState: state,
      },
    });
    const payload = (await bridge(
      "discover",
      { tool: "fetch", limit: 50 },
      new AbortController().signal,
    )) as { page: number; page_size: number; total: number; total_pages: number; results: CapabilityRow[] };
    expect(payload).toMatchObject({ page: 1, page_size: 50, total_pages: 1 });
    expect(payload.total).toBe(payload.results.length);
    const rows = payload.results;
    const tavily = rows.find((row) => row.sourceId === "native:tavily");
    expect(tavily).toMatchObject({ tool: "fetch", available: false });
    expect(tavily?.capability.description).toContain("普通网页正文");
    expect(rows.find((row) => row.sourceId === "native:firecrawl")).toMatchObject({
      available: true,
    });
    expect(rows.some((row) => row.sourceId === "builtin:web")).toBe(true);
  });

  it("默认 fuzzy 精确命中 exa 与 searxng 的 ID、名称或别名时只返回对应来源，共享别名返回全部精确来源", async () => {
    const settings = defaultSettings();
    const secrets = defaultSecrets();
    settings.search.exa.enabled = true;
    secrets.search.exa.api_key = "exa-secret";
    settings.search.sources = {
      searx: {
        type: "searxng",
        url: "http://searxng.invalid",
        timeout_ms: 1000,
        display_name: "SearXNG 聚合",
        description: "包含 exa 字样的公开说明，避免模糊匹配串源",
        aliases: ["searx_alias", "多源共享别名"],
      },
      mirror: {
        type: "searxng",
        url: "http://mirror.invalid",
        timeout_ms: 1000,
        display_name: "镜像搜索",
        aliases: ["多源共享别名"],
      },
    };
    const state = newState();
    const options = {
      settings,
      secrets,
      logger,
      sourceState: state,
      tool: "search" as const,
      limit: 50,
    };
    const [byName, byId, byAlias, searxById, searxByAlias, shared] = await Promise.all([
      searchCapabilityCatalog({ ...options, query: "exa" }),
      searchCapabilityCatalog({ ...options, query: "gateway.search:exa" }),
      searchCapabilityCatalog({ ...options, query: "exaapi" }),
      searchCapabilityCatalog({ ...options, query: "searx" }),
      searchCapabilityCatalog({ ...options, query: "searx_alias" }),
      searchCapabilityCatalog({ ...options, query: "多源共享别名" }),
    ]);
    for (const result of [byName, byId, byAlias]) {
      const rows = result.structuredContent.results as CapabilityRow[];
      expect(rows).toHaveLength(3);
      expect(rows.every((row) => row.sourceId === "gateway.search:exa")).toBe(true);
      expect(new Set(rows.map((row) => row.capability.category))).toEqual(
        new Set(["general", "news", "finance"]),
      );
    }
    for (const result of [searxById, searxByAlias]) {
      const rows = result.structuredContent.results as CapabilityRow[];
      expect(rows.length).toBeGreaterThan(1);
      expect(rows.every((row) => row.sourceId === "searx")).toBe(true);
      expect(new Set(rows.map((row) => row.capability.category)).size).toBeGreaterThan(1);
    }
    const sharedRows = shared.structuredContent.results as CapabilityRow[];
    expect(new Set(sharedRows.map((row) => row.sourceId))).toEqual(
      new Set(["searx", "mirror"]),
    );
    expect(sharedRows.some((row) => row.sourceId === "gateway.search:exa")).toBe(false);
  });

  it("Python 本地 discover 与 MCP search_capabilities 共用来源精确优先的模糊规则", async () => {
    const settings = defaultSettings();
    const secrets = defaultSecrets();
    settings.search.exa.enabled = true;
    secrets.search.exa.api_key = "exa-secret";
    settings.search.sources = {
      searx: {
        type: "searxng",
        url: "http://searxng.invalid",
        timeout_ms: 1000,
        description: "包含 exa 字样的公开说明",
      },
    };
    const state = newState();
    const toolResult = await searchCapabilityCatalog({
      settings,
      secrets,
      logger,
      sourceState: state,
      query: "exa",
      tool: "search",
      limit: 50,
    });
    const bridge = createGatewayPythonBridge({
      settings,
      secrets,
      logger,
      cwd: process.cwd(),
      services: {
        searchService: { search: async () => ({ ok: false, text: "" }) },
        fetchService: {
          fetch: async () => ({ ok: false, text: "" }),
          resolve: async () => ({ ok: false, text: "", ref: "" }),
        },
        fetchStore: {} as never,
        extensions: {
          registry: { list: () => [] },
          objects: new Map(),
          adapters: {} as never,
        },
        sourceState: state,
      },
    });
    const payload = (await bridge(
      "discover",
      { query: "exa", tool: "search", limit: 50 },
      new AbortController().signal,
    )) as { page: number; page_size: number; total: number; total_pages: number; results: CapabilityRow[] };
    expect(payload).toEqual(toolResult.structuredContent);
    const rows = payload.results;
    expect(rows).toHaveLength(3);
    expect(rows.every((row) => row.sourceId === "gateway.search:exa")).toBe(true);
  });
});
