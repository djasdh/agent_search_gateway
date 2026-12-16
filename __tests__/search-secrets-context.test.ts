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

describe("SearchService 完整 secrets 上下文", () => {
  it("未传切片密钥时回退到 deps.secrets 中的搜索源凭据，且保留显式切片优先级", async () => {
    const calls: Array<{ url: string; headers: Record<string, string> }> = [];
    vi.stubGlobal(
      "fetch",
      makeFetchStub((url, init) => {
        calls.push({ url, headers: (init.headers ?? {}) as Record<string, string> });
        if (url.startsWith("https://api.exa.ai/search")) {
          return json({
            results: [{ url: "https://exa.example/a", title: "Exa Hit", highlights: ["ctx"] }],
          });
        }
        throw new Error(`unexpected fetch ${url}`);
      }).fetch,
    );
    const settings = makeSettings({
      searxng: { url: "http://searxng.test", timeout_ms: 200 },
      rerank: { enabled: false, engine_boost: {} },
      search: {
        quota_enabled: false,
        cache_ttl_ms: 60_000,
        exa: { enabled: true },
      },
    });
    const secrets = makeSecrets({ search: { exa: { api_key: "secret-context-key" } } });
    const deps: SearchSettingsDeps = {
      search: settings.search,
      rerank: settings.rerank,
      searxng: settings.searxng,
      saucenao_api_key: "",
      deepseek_api_key: "",
      secrets: secrets as unknown as Record<string, unknown>,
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

    // 显式切片密钥非空时仍优先于 secrets 值（旧调用兼容）
    const explicit = createSearchService(
      { ...deps, exa_api_key: "explicit-slice-key" },
      domainFilter,
      silentLogger,
    );
    const explicitRes = await explicit.search({
      query: "explicit context",
      categories: "general",
      engines: "gateway.search:exa",
    });
    expect(explicitRes.ok).toBe(true);
    expect(calls.at(-1)?.headers["x-api-key"]).toBe("explicit-slice-key");
  });
});
