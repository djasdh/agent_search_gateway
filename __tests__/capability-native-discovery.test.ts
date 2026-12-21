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
    const rows = (await bridge(
      "discover",
      { tool: "fetch", limit: 50 },
      new AbortController().signal,
    )) as CapabilityRow[];
    const tavily = rows.find((row) => row.sourceId === "native:tavily");
    expect(tavily).toMatchObject({ tool: "fetch", available: false });
    expect(tavily?.capability.description).toContain("普通网页正文");
    expect(rows.find((row) => row.sourceId === "native:firecrawl")).toMatchObject({
      available: true,
    });
    expect(rows.some((row) => row.sourceId === "builtin:web")).toBe(true);
  });
});
