import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { sourceFeedback, sourcePolicy } from "../src/sources/policy.js";
import { createSourceState } from "../src/sources/state.js";

const ENV_KEYS = [
  "EXA_API_KEY",
  "TAVILY_API_KEY",
  "FIRECRAWL_API_KEY",
  "ZHIHU_ACCESS_SECRET",
  "DEEPSEEK_API_KEY",
  "SAUCENAO_API_KEY",
] as const;

const savedEnv = new Map<string, string | undefined>();

beforeEach(() => {
  for (const key of ENV_KEYS) {
    savedEnv.set(key, process.env[key]);
    delete process.env[key];
  }
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    const value = savedEnv.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  savedEnv.clear();
});

function secretsFor(vendor: string, apiKey: string): unknown {
  return { search: { [vendor]: { api_key: apiKey } } };
}

describe("来源默认额度声明（官方可核验事实）", () => {
  it("Tavily：搜索 basic 1 credit、抓取 Extract basic 单 URL 1/5 credit，免费 1000 credits/月", () => {
    const search = sourcePolicy({}, {}, "search", "gateway.search:tavily");
    const fetch = sourcePolicy({}, {}, "fetch", "native:tavily");

    expect(search).toMatchObject({
      limit: 1000,
      period: "monthly",
      retryMs: 86_400_000,
      units: 1,
      unit: "credits",
    });
    expect(fetch).toMatchObject({
      limit: 1000,
      period: "monthly",
      retryMs: 86_400_000,
      units: 0.2,
      unit: "credits",
    });
    expect(fetch.account).toBe(search.account);
  });

  it("Firecrawl：搜索按有效召回量每 10 条 2 credits 向上取整，抓取 1 credit/页", () => {
    const search = sourcePolicy({}, {}, "search", "gateway.search:firecrawl");
    const fetch = sourcePolicy({}, {}, "fetch", "native:firecrawl");

    expect(search).toMatchObject({
      limit: 1000,
      period: "monthly",
      retryMs: 86_400_000,
      units: 2,
      unit: "credits",
    });
    expect(fetch).toMatchObject({
      limit: 1000,
      period: "monthly",
      retryMs: 86_400_000,
      units: 1,
      unit: "credits",
    });
    expect(fetch.account).toBe(search.account);

    // 有效召回量不超过配置 limit（缺省 10）。
    expect(sourcePolicy({}, {}, "search", "gateway.search:firecrawl", 11).units).toBe(2);
    const config = { search: { firecrawl: { limit: 25 } } };
    expect(sourcePolicy(config, {}, "search", "gateway.search:firecrawl", 1).units).toBe(2);
    expect(sourcePolicy(config, {}, "search", "gateway.search:firecrawl", 11).units).toBe(4);
    expect(sourcePolicy(config, {}, "search", "gateway.search:firecrawl", 25).units).toBe(6);
    expect(sourcePolicy(config, {}, "search", "gateway.search:firecrawl", 50).units).toBe(6);
  });

  it("Exa：Starter $10/月，auto+highlights 按 USD 预扣 $7/千次 + 超出 10 条 $1/千条", () => {
    const def = sourcePolicy({}, {}, "search", "gateway.search:exa");
    expect(def).toMatchObject({ limit: 10, period: "monthly", retryMs: 86_400_000, unit: "usd" });
    expect(def.units).toBeCloseTo(0.007, 12);
    // 有效召回量不超过配置 limit（缺省 10）。
    expect(sourcePolicy({}, {}, "search", "gateway.search:exa", 20).units).toBeCloseTo(0.007, 12);

    const config = { search: { exa: { limit: 20 } } };
    expect(sourcePolicy(config, {}, "search", "gateway.search:exa", 10).units).toBeCloseTo(0.007, 12);
    expect(sourcePolicy(config, {}, "search", "gateway.search:exa", 11).units).toBeCloseTo(0.008, 12);
    expect(sourcePolicy(config, {}, "search", "gateway.search:exa", 20).units).toBeCloseTo(0.017, 12);
    expect(sourcePolicy(config, {}, "search", "gateway.search:exa", 50).units).toBeCloseTo(0.017, 12);
  });

  it("知乎：缺省动态免费模式按 zhihu_search/global_search 隔离；显式 limit 共享账户预算", () => {
    const secrets = secretsFor("zhihu", "zhihu-secret-key");
    const site = sourcePolicy({}, secrets, "search", "gateway.search:zhihu");
    const web = sourcePolicy({}, secrets, "search", "gateway.search:zhihu_web");
    expect(site).toMatchObject({ limit: -1, period: "daily", retryMs: 86_400_000, units: 1, unit: "requests" });
    expect(web).toMatchObject({ limit: -1, period: "daily", retryMs: 86_400_000, units: 1, unit: "requests" });
    expect(site.account).not.toBe(web.account);
    expect(site.account).toContain("zhihu_search");
    expect(web.account).toContain("global_search");
    expect(site.account).not.toContain("zhihu-secret-key");

    // 仅配置恢复参数但未配置 limit 仍属动态免费模式：来源账户隔离。
    const dynamicConfig = {
      search: { zhihu: { quota: { period: "daily", retry_interval: 60 } } },
    };
    expect(sourcePolicy(dynamicConfig, secrets, "search", "gateway.search:zhihu").account).not.toBe(
      sourcePolicy(dynamicConfig, secrets, "search", "gateway.search:zhihu_web").account,
    );

    const config = {
      search: { zhihu: { quota: { limit: 20, period: "once", retry_interval: 120 } } },
    };
    const siteCfg = sourcePolicy(config, secrets, "search", "gateway.search:zhihu");
    const webCfg = sourcePolicy(config, secrets, "search", "gateway.search:zhihu_web");
    expect(siteCfg).toMatchObject({ limit: 20, period: "once", retryMs: 120_000 });
    expect(webCfg).toEqual(siteCfg);

    // 显式 -1 也属于显式限额模式，站内/全网继续共享账户预算。
    const unlimited = { search: { zhihu: { quota: { limit: -1 } } } };
    const siteUnlimited = sourcePolicy(unlimited, secrets, "search", "gateway.search:zhihu");
    const webUnlimited = sourcePolicy(unlimited, secrets, "search", "gateway.search:zhihu_web");
    expect(siteUnlimited.account).toBe(webUnlimited.account);
  });

  it("知乎缺省动态模式一侧明确耗尽不阻断另一侧；显式共享预算两侧共用同一账户", () => {
    const secrets = secretsFor("zhihu", "zhihu-secret-key");
    const site = sourcePolicy({}, secrets, "search", "gateway.search:zhihu");
    const web = sourcePolicy({}, secrets, "search", "gateway.search:zhihu_web");
    const state = createSourceState({ now: () => 1000 });
    const settleSite = state.reserve(site);
    expect(settleSite).toBeDefined();
    settleSite?.(sourceFeedback(site, { usage: [{ unit: "requests", amount: 0 }] }, {
      category: "quota_exhausted",
    }));
    expect(state.status(site).available).toBe(false);
    expect(state.status(web).available).toBe(true);

    const sharedConfig = { search: { zhihu: { quota: { limit: 5 } } } };
    const sharedSite = sourcePolicy(sharedConfig, secrets, "search", "gateway.search:zhihu");
    const sharedWeb = sourcePolicy(sharedConfig, secrets, "search", "gateway.search:zhihu_web");
    const sharedState = createSourceState({ now: () => 1000 });
    const settleShared = sharedState.reserve(sharedSite);
    expect(settleShared).toBeDefined();
    settleShared?.(sourceFeedback(sharedSite, { usage: [{ unit: "requests", amount: 0 }] }, {
      category: "quota_exhausted",
    }));
    expect(sharedState.status(sharedWeb).available).toBe(false);
  });

  it("DeepSeek：官方 API 无固定免费额度默认 0，显式正额度或 -1 才可用；自建 base_url 默认不限", () => {
    const official = sourcePolicy({}, {}, "search", "gateway.upstream:deepseek");
    expect(official).toMatchObject({ limit: 0, period: "daily", units: 1, unit: "requests" });
    expect(sourcePolicy({ search: { deepseek: { mode: "harness" } } }, {}, "search", "gateway.upstream:deepseek")).toMatchObject({
      limit: 0,
    });

    const configured = sourcePolicy(
      { search: { deepseek: { quota: { limit: 30, period: "daily", retry_interval: 45 } } } },
      {},
      "search",
      "gateway.upstream:deepseek",
    );
    expect(configured).toMatchObject({ limit: 30, period: "daily", retryMs: 45_000 });
    const unlimited = sourcePolicy(
      { search: { deepseek: { quota: { limit: -1 } } } },
      {},
      "search",
      "gateway.upstream:deepseek",
    );
    expect(unlimited.limit).toBe(-1);

    const selfHostedRaw = sourcePolicy(
      { search: { deepseek: { api: { base_url: "http://127.0.0.1:9000/v1/tools" } } } },
      {},
      "search",
      "gateway.upstream:deepseek",
    );
    expect(selfHostedRaw).toMatchObject({ limit: -1, period: "daily", units: 1, unit: "requests" });
    const selfHostedHarness = sourcePolicy(
      { search: { deepseek: { mode: "harness", harness: { base_url: "http://127.0.0.1:9000/anthropic/v1" } } } },
      {},
      "search",
      "gateway.upstream:deepseek",
    );
    expect(selfHostedHarness).toMatchObject({ limit: -1, period: "daily", units: 1, unit: "requests" });
    const officialHarness = sourcePolicy(
      { search: { deepseek: { mode: "harness", harness: { base_url: "https://api.deepseek.com/anthropic/v1" } } } },
      {},
      "search",
      "gateway.upstream:deepseek",
    );
    expect(officialHarness.limit).toBe(0);

    process.env.DEEPSEEK_API_KEY = "ds-env-key";
    const fromEnv = sourcePolicy({}, {}, "search", "gateway.upstream:deepseek");
    const fromSecret = sourcePolicy({}, secretsFor("deepseek", "ds-env-key"), "search", "gateway.upstream:deepseek");
    expect(fromEnv.account).toBe(fromSecret.account);
    expect(fromEnv.account).toContain("deepseek:");
    expect(fromEnv.account).not.toContain("ds-env-key");
  });
});

describe("配置覆盖与搜索/抓取共享预算", () => {
  it("search.<vendor>.quota 单边配置 limit/period 被抓取继承，retry_interval 不跨侧继承", () => {
    const config = {
      search: { tavily: { quota: { limit: 50, period: "daily", retry_interval: 30 } } },
    };
    const search = sourcePolicy(config, {}, "search", "gateway.search:tavily");
    const fetch = sourcePolicy(config, {}, "fetch", "native:tavily");
    expect(search).toMatchObject({ limit: 50, period: "daily", retryMs: 30_000 });
    expect(fetch).toMatchObject({ limit: 50, period: "daily", retryMs: 86_400_000, units: 0.2 });
  });

  it("fetch.<vendor>.quota 单边配置 limit/period 被搜索继承，retry_interval 独立", () => {
    const config = {
      fetch: { firecrawl: { quota: { limit: 40, period: "once", retry_interval: 45 } } },
    };
    const search = sourcePolicy(config, {}, "search", "gateway.search:firecrawl");
    const fetch = sourcePolicy(config, {}, "fetch", "native:firecrawl");
    expect(search).toMatchObject({ limit: 40, period: "once", retryMs: 86_400_000, units: 2 });
    expect(fetch).toMatchObject({ limit: 40, period: "once", retryMs: 45_000, units: 1 });
  });

  it("同厂商两侧可独立设置 retry_interval，limit/period 保持一致", () => {
    const config = {
      search: {
        firecrawl: { quota: { limit: 5, period: "monthly", retry_interval: 10 } },
      },
      fetch: {
        firecrawl: { quota: { limit: 5, period: "monthly", retry_interval: 30 } },
      },
    };
    const search = sourcePolicy(config, {}, "search", "gateway.search:firecrawl");
    const fetch = sourcePolicy(config, {}, "fetch", "native:firecrawl");
    expect(search).toMatchObject({ limit: 5, period: "monthly", retryMs: 10_000 });
    expect(fetch).toMatchObject({ limit: 5, period: "monthly", retryMs: 30_000 });
  });

  it("limit=-1 明确不限、limit=0 保持为零，不被默认值回填", () => {
    const unlimited = sourcePolicy(
      { search: { tavily: { quota: { limit: -1 } } } },
      {},
      "search",
      "gateway.search:tavily",
    );
    expect(unlimited.limit).toBe(-1);
    expect(unlimited.period).toBe("monthly");

    const zero = sourcePolicy(
      { fetch: { tavily: { quota: { limit: 0 } } } },
      {},
      "fetch",
      "native:tavily",
    );
    expect(zero.limit).toBe(0);
    expect(sourcePolicy({}, {}, "search", "gateway.search:tavily").limit).toBe(1000);
  });

  it("配置搜索源读取 search.sources.<key>.quota；SearXNG 具名子项共享父来源", () => {
    const config = {
      search: {
        sources: {
          searxng: {
            type: "searxng",
            url: "http://127.0.0.1:8888",
            quota: { limit: 100, period: "daily", retry_interval: 60 },
          },
          remote: {
            type: "mcp",
            quota: { limit: 0 },
          },
        },
      },
    };
    const searxng = sourcePolicy(config, {}, "search", "searxng");
    expect(searxng).toMatchObject({
      account: "source:search:searxng",
      limit: 100,
      period: "daily",
      retryMs: 60_000,
      units: 1,
      unit: "requests",
    });
    const named = sourcePolicy(config, {}, "search", "searxng:baidu");
    expect(named).toEqual(searxng);

    const remote = sourcePolicy(config, {}, "search", "remote");
    expect(remote).toMatchObject({ account: "source:search:remote", limit: 0 });
    expect(remote.period).toBe("daily");

    const plain = sourcePolicy({}, {}, "search", "searxng");
    expect(plain).toMatchObject({ limit: -1, period: "daily", units: 1, unit: "requests" });
    const fetchBuiltin = sourcePolicy({}, {}, "fetch", "builtin:web");
    expect(fetchBuiltin).toMatchObject({
      account: "source:fetch:builtin:web",
      limit: -1,
      period: "daily",
      units: 1,
    });
  });

  it("名为 tavily/exa 的配置源实例独立于原生来源，不读取原生配额也不共享账户", () => {
    const config = {
      search: {
        tavily: { quota: { limit: 100 } },
        exa: { quota: { limit: 55 } },
        sources: {
          tavily: { type: "searxng", quota: { limit: 7, period: "daily" } },
          exa: { type: "mcp", quota: { limit: 3 } },
        },
      },
    };
    const nativeTavily = sourcePolicy(config, {}, "search", "gateway.search:tavily");
    const configuredTavily = sourcePolicy(config, {}, "search", "tavily");
    expect(nativeTavily).toMatchObject({ limit: 100, period: "monthly" });
    expect(configuredTavily).toMatchObject({
      account: "source:search:tavily",
      limit: 7,
      period: "daily",
      units: 1,
      unit: "requests",
    });
    expect(configuredTavily.account).not.toBe(nativeTavily.account);

    const nativeExa = sourcePolicy(config, {}, "search", "gateway.search:exa");
    const configuredExa = sourcePolicy(config, {}, "search", "exa");
    expect(nativeExa.limit).toBe(55);
    expect(configuredExa).toMatchObject({ account: "source:search:exa", limit: 3 });
    expect(configuredExa.account).not.toBe(nativeExa.account);
  });
});

describe("反图与第三方扩展逐源 quota", () => {
  it("三原生反图源读取各自 quota 路径，未配置时明确不限不臆造固定额度", () => {
    for (const id of [
      "gateway.reverse_image:saucenao",
      "gateway.reverse_image:baidu",
      "gateway.reverse_image:tracemoe",
    ]) {
      expect(sourcePolicy({}, {}, "search", id)).toMatchObject({
        limit: -1,
        period: "daily",
        retryMs: 86_400_000,
        units: 1,
        unit: "requests",
      });
    }

    const config = {
      search: {
        reverse_image: {
          saucenao: { quota: { limit: 5, period: "daily", retry_interval: 60 } },
          baidu: { quota: { limit: 2, retry_interval: 30 } },
          tracemoe_quota: { limit: 3, period: "once", retry_interval: 10 },
        },
      },
    };
    expect(sourcePolicy(config, {}, "search", "gateway.reverse_image:saucenao")).toMatchObject({
      limit: 5,
      period: "daily",
      retryMs: 60_000,
    });
    expect(sourcePolicy(config, {}, "search", "gateway.reverse_image:baidu")).toMatchObject({
      limit: 2,
      period: "daily",
      retryMs: 30_000,
    });
    expect(sourcePolicy(config, {}, "search", "gateway.reverse_image:tracemoe")).toMatchObject({
      limit: 3,
      period: "once",
      retryMs: 10_000,
    });
  });

  it("SauceNAO 账户以 secrets.search.reverse_image.saucenao.api_key 及环境变量隔离", () => {
    const id = "gateway.reverse_image:saucenao";
    const mk = (key: string) => ({ search: { reverse_image: { saucenao: { api_key: key } } } });
    const a1 = sourcePolicy({}, mk("sauce-key-a"), "search", id);
    const a1b = sourcePolicy({}, mk("sauce-key-a"), "search", id);
    const a2 = sourcePolicy({}, mk("sauce-key-b"), "search", id);
    expect(a1.account).toBe(a1b.account);
    expect(a1.account).not.toBe(a2.account);
    expect(a1.account).toContain("saucenao:");
    expect(a1.account).not.toContain("sauce-key-a");

    process.env.SAUCENAO_API_KEY = "sauce-env-key";
    const fromEnv = sourcePolicy({}, {}, "search", id);
    const fromSecret = sourcePolicy({}, mk("sauce-env-key"), "search", id);
    expect(fromEnv.account).toBe(fromSecret.account);
    expect(fromEnv.account).not.toContain("sauce-env-key");

    // baidu / tracemoe 无密钥，保持各自来源账户前缀。
    expect(sourcePolicy({}, {}, "search", "gateway.reverse_image:baidu").account).toBe(
      "source:search:gateway.reverse_image:baidu",
    );
    expect(sourcePolicy({}, {}, "search", "gateway.reverse_image:tracemoe").account).toBe(
      "source:search:gateway.reverse_image:tracemoe",
    );
  });

  it("第三方搜索扩展读取 extensions.<完整engineId>.quota", () => {
    const id = "gateway.search:ext-demo";
    const config = {
      extensions: {
        [id]: { quota: { limit: 4, period: "once", retry_interval: 15 } },
      },
    };
    expect(sourcePolicy(config, {}, "search", id)).toMatchObject({
      account: `source:search:${id}`,
      limit: 4,
      period: "once",
      retryMs: 15_000,
      units: 1,
      unit: "requests",
    });
    expect(sourcePolicy({}, {}, "search", id)).toMatchObject({ limit: -1, period: "daily" });
  });
});

describe("账户复用、隔离与密钥解析", () => {
  it("同厂商同 api_key 的搜索与抓取账户一致，账户只含稳定哈希且不含原始密钥", () => {
    const secrets = secretsFor("tavily", "tvly-super-secret-123");
    const search = sourcePolicy({}, secrets, "search", "gateway.search:tavily");
    const fetch = sourcePolicy({}, secrets, "fetch", "native:tavily");
    expect(search.account).toBe(fetch.account);
    expect(search.account).toContain("tavily:");
    expect(search.account).not.toContain("tvly-super-secret-123");
    expect(search.account).toBe(sourcePolicy({}, secrets, "search", "gateway.search:tavily").account);
  });

  it("不同 api_key、不同厂商均隔离账户；知乎站内/全网共享", () => {
    const a1 = sourcePolicy({}, secretsFor("tavily", "key-a"), "search", "gateway.search:tavily");
    const a2 = sourcePolicy({}, secretsFor("tavily", "key-b"), "search", "gateway.search:tavily");
    const exa = sourcePolicy({}, secretsFor("exa", "key-a"), "search", "gateway.search:exa");
    expect(a1.account).not.toBe(a2.account);
    expect(a1.account).not.toBe(exa.account);

    const zhihuSecrets = secretsFor("zhihu", "zhihu-key");
    const site = sourcePolicy({}, zhihuSecrets, "search", "gateway.search:zhihu");
    const web = sourcePolicy({}, zhihuSecrets, "search", "gateway.search:zhihu_web");
    expect(site.account).not.toBe(web.account);
    const sharedConfig = { search: { zhihu: { quota: { limit: 10 } } } };
    const sharedSite = sourcePolicy(sharedConfig, zhihuSecrets, "search", "gateway.search:zhihu");
    const sharedWeb = sourcePolicy(sharedConfig, zhihuSecrets, "search", "gateway.search:zhihu_web");
    expect(sharedSite.account).toBe(sharedWeb.account);
    const other = sourcePolicy(sharedConfig, secretsFor("zhihu", "zhihu-key-2"), "search", "gateway.search:zhihu");
    expect(sharedSite.account).not.toBe(other.account);
  });

  it("复用 secrets env: 引用与标准环境变量解析，与原生 provider 行为一致", () => {
    process.env.EXA_API_KEY = "env-exa-key";
    const fromEnv = sourcePolicy({}, {}, "search", "gateway.search:exa");
    const fromSecret = sourcePolicy({}, secretsFor("exa", "env-exa-key"), "search", "gateway.search:exa");
    const fromRef = sourcePolicy({}, secretsFor("exa", "env:EXA_API_KEY"), "search", "gateway.search:exa");
    expect(fromEnv.account).toBe(fromSecret.account);
    expect(fromRef.account).toBe(fromSecret.account);
    expect(fromEnv.account).not.toContain("env-exa-key");

    process.env.TAVILY_API_KEY = "env-tavily-key";
    const tavily = sourcePolicy({}, {}, "fetch", "native:tavily");
    const tavilySearch = sourcePolicy({}, {}, "search", "gateway.search:tavily");
    expect(tavily.account).toBe(tavilySearch.account);
    expect(tavily.account).not.toContain("env-tavily-key");

    process.env.ZHIHU_ACCESS_SECRET = "zhihu-env";
    const sharedZhihu = { search: { zhihu: { quota: { limit: -1 } } } };
    const zhihuSite = sourcePolicy(sharedZhihu, {}, "search", "gateway.search:zhihu");
    const zhihuWeb = sourcePolicy(sharedZhihu, {}, "search", "gateway.search:zhihu_web");
    expect(zhihuSite.account).toBe(zhihuWeb.account);
    expect(zhihuSite.account).not.toContain("zhihu-env");
  });
});

describe("sourceFeedback 计费提取与明确错误语义", () => {
  it("Tavily/Firecrawl 只提取精确匹配 credit 单位的实际用量，未知或单位不匹配不伪造", () => {
    const p = sourcePolicy({}, {}, "search", "gateway.search:tavily");
    expect(sourceFeedback(p, { usage: [{ unit: "credits", amount: 2 }] })).toEqual({ used: 2 });
    expect(sourceFeedback(p, { usage: [{ unit: "credit", amount: 1 }] })).toEqual({});
    expect(
      sourceFeedback(p, {
        usage: [
          { unit: "credits", amount: 2 },
          { unit: "credits", amount: 0.5 },
        ],
      }),
    ).toEqual({ used: 2.5 });
    expect(sourceFeedback(p, { usage: [{ unit: "credits", amount: 0 }] })).toEqual({ used: 0 });
    expect(sourceFeedback(p, { upstreamCalls: 1 })).toEqual({});
    expect(sourceFeedback(p, { usage: [{ unit: "requests", amount: 1 }] })).toEqual({});
    expect(sourceFeedback(p)).toEqual({});
  });

  it("Fetch billing 同样按预扣单位提取；缺项保留预扣（返回空对象）", () => {
    const p = sourcePolicy({}, {}, "fetch", "native:tavily");
    expect(sourceFeedback(p, { usage: [{ unit: "credits", amount: 0.2 }] })).toEqual({ used: 0.2 });
    expect(sourceFeedback(p, {})).toEqual({});
  });

  it("requests 来源提取精确 usage 或 upstreamCalls；Exa 只提取同单位 USD usage/cost", () => {
    const zhihu = sourcePolicy({}, {}, "search", "gateway.search:zhihu");
    expect(sourceFeedback(zhihu, { upstreamCalls: 1 })).toEqual({ used: 1 });
    expect(sourceFeedback(zhihu, { usage: [{ unit: "requests", amount: 3 }] })).toEqual({ used: 3 });
    expect(sourceFeedback(zhihu, { usage: [{ unit: "calls", amount: 2 }] })).toEqual({});

    const exa = sourcePolicy({}, {}, "search", "gateway.search:exa");
    expect(
      sourceFeedback(exa, { cost: { currency: "USD", amount: 0.012, estimated: true } }),
    ).toEqual({ used: 0.012 });
    expect(sourceFeedback(exa, { usage: [{ unit: "usd", amount: 0.007 }] })).toEqual({ used: 0.007 });
    expect(sourceFeedback(exa, { usage: [{ unit: "credits", amount: 0.008 }] })).toEqual({});
    expect(
      sourceFeedback(exa, { cost: { currency: "EUR", amount: 1, estimated: false } }),
    ).toEqual({});
    expect(sourceFeedback(exa, { upstreamCalls: 1 })).toEqual({});
  });

  it("明确耗尽才 exhausted：优先保留上游明确正等待时间，否则用逐源重试间隔", () => {
    const p = sourcePolicy(
      { search: { tavily: { quota: { retry_interval: 300 } } } },
      {},
      "search",
      "gateway.search:tavily",
    );
    expect(sourceFeedback(p, undefined, { category: "quota_exhausted" })).toEqual({
      exhausted: true,
      retryAfterMs: 300_000,
    });
    expect(sourceFeedback(p, undefined, { quotaExhausted: true })).toEqual({
      exhausted: true,
      retryAfterMs: 300_000,
    });
    expect(
      sourceFeedback(p, undefined, { quotaExhausted: true, retryAfterMs: 1500 }),
    ).toEqual({ exhausted: true, retryAfterMs: 1500 });
    expect(
      sourceFeedback(p, undefined, {
        quotaExhausted: true,
        category: "rate_limited",
        retryAfterMs: 100,
      }),
    ).toEqual({ exhausted: true, retryAfterMs: 100 });
    expect(
      sourceFeedback(p, undefined, { category: "quota_exhausted", retryAfterMs: 0 }),
    ).toEqual({ exhausted: true, retryAfterMs: 300_000 });
    expect(sourceFeedback(p, undefined, { category: "unavailable" })).toEqual({});
    expect(
      sourceFeedback(p, { usage: [{ unit: "credits", amount: 1 }] }, { quotaExhausted: true }),
    ).toEqual({ used: 1, exhausted: true, retryAfterMs: 300_000 });
  });

  it("rate_limited 仅在有明确正 retryAfterMs 时暂跳，不推断 exhausted", () => {
    const p = sourcePolicy({}, {}, "search", "gateway.search:tavily");
    expect(sourceFeedback(p, undefined, { category: "rate_limited", retryAfterMs: 1500 })).toEqual({
      retryAfterMs: 1500,
    });
    expect(sourceFeedback(p, undefined, { category: "rate_limited" })).toEqual({});
    expect(sourceFeedback(p, undefined, { category: "rate_limited", retryAfterMs: 0 })).toEqual({});
    expect(sourceFeedback(p, undefined, { category: "rate_limited", retryAfterMs: -1 })).toEqual({});
    expect(sourceFeedback(p, undefined, { category: "rate_limited", retryAfterMs: Number.NaN })).toEqual({});
    expect(sourceFeedback(p, undefined, { category: "unavailable", retryAfterMs: 1500 })).toEqual({});
    expect(
      sourceFeedback(p, undefined, { quotaExhausted: false, category: "rate_limited", retryAfterMs: 0 }),
    ).toEqual({});
  });

  it("不限来源仍支持明确耗尽反馈；默认冷却 86400 秒", () => {
    const p = sourcePolicy({}, {}, "search", "searxng");
    expect(p.limit).toBe(-1);
    expect(sourceFeedback(p, undefined, { quotaExhausted: true })).toEqual({
      exhausted: true,
      retryAfterMs: 86_400_000,
    });
    expect(sourceFeedback(p, undefined, { category: "rate_limited", retryAfterMs: 2000 })).toEqual({
      retryAfterMs: 2000,
    });
  });
});
