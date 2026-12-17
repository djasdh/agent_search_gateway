import { afterEach, describe, expect, it, vi } from "vitest";
import type { DomainFilter } from "../src/filter/domain-filter.js";
import { Logger } from "../src/logger.js";
import { createSearchService, type SearchSettingsDeps } from "../src/search/service.js";
import { makeFetchStub } from "./helpers/network.js";
import { makeSecrets, makeSettings, searchServiceDeps } from "./helpers/settings.js";

const silentLogger = new Logger("error");
silentLogger.debug = () => {};
silentLogger.info = () => {};
silentLogger.warn = () => {};
silentLogger.error = () => {};

const domainFilter: DomainFilter = { enabled: false, blocked: new Set(), allowlist: new Set(), count: 0 };
const JSON_HEADERS = { "Content-Type": "application/json" };

afterEach(() => {
  vi.unstubAllGlobals();
});

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });
}

function exaFetchRecorder(calls: Array<{ url: string; headers: Record<string, string> }>) {
  return makeFetchStub((url, init) => {
    calls.push({ url, headers: (init.headers ?? {}) as Record<string, string> });
    if (url.startsWith("https://api.exa.ai/search")) {
      return json({
        results: [{ url: "https://exa.example/a", title: "Exa Hit", highlights: ["ctx"] }],
      });
    }
    throw new Error(`unexpected fetch ${url}`);
  }).fetch;
}

function exaSettings() {
  return makeSettings({
    searxng: { url: "http://searxng.test", timeout_ms: 200 },
    rerank: { enabled: false, engine_boost: {} },
    search: {
      exa: { enabled: true },
    },
  });
}

describe("SearchService secrets.search 上下文", () => {
  it("直接构造 SearchSettingsDeps 时由 secrets.search 提供原生源凭据", async () => {
    const calls: Array<{ url: string; headers: Record<string, string> }> = [];
    vi.stubGlobal("fetch", exaFetchRecorder(calls));
    const settings = exaSettings();
    const secrets = makeSecrets({ search: { exa: { api_key: "secret-context-key" } } });
    const deps: SearchSettingsDeps = {
      search: settings.search,
      rerank: settings.rerank,
      searxng: settings.searxng,
      secrets: { search: secrets.search },
    };
    const svc = createSearchService(deps, domainFilter, silentLogger);
    const res = await svc.search({
      query: "secret context",
      categories: "general",
      engines: "gateway.search:exa",
    });
    expect(res.ok).toBe(true);
    expect(res.text).toContain("Exa Hit");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.headers["x-api-key"]).toBe("secret-context-key");
  });

  it("helper searchServiceDeps 透传 secrets.search 中的搜索源凭据", async () => {
    const calls: Array<{ url: string; headers: Record<string, string> }> = [];
    vi.stubGlobal("fetch", exaFetchRecorder(calls));
    const settings = exaSettings();
    const secrets = makeSecrets({ search: { exa: { api_key: "helper-context-key" } } });
    const svc = createSearchService(searchServiceDeps(settings, secrets), domainFilter, silentLogger);
    const res = await svc.search({
      query: "helper secret context",
      categories: "general",
      engines: "gateway.search:exa",
    });
    expect(res.ok).toBe(true);
    expect(res.text).toContain("Exa Hit");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.headers["x-api-key"]).toBe("helper-context-key");
  });
});
