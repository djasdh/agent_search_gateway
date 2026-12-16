import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildStandardDataset,
  categoryKey,
  EXTRA_QUERIES,
  QUERIES,
  QUERIES_PER_ROUND,
  STANDARD_ROUNDS,
} from "../bench/queries.js";
import {
  collectSecretStrings,
  redactString,
  redactValue,
  sanitizeHeaders,
  sanitizeMetricsForStorage,
  secretsConfiguredList,
} from "../bench/redact.js";

afterEach(() => {
  /* 无全局状态；保持与其他测试一致 */
});

describe("共享 5×20 查询集（从 scripts/bench-timing.ts 提取）", () => {
  it("脚本与测试设施共享同一份查询定义，无第二套数据", () => {
    const script = readFileSync(join(process.cwd(), "scripts", "bench-timing.ts"), "utf8");
    expect(script).toContain('from "../bench/queries.js"');
    expect(script).not.toContain("量子计算最新突破");
    expect(script).toContain("createRuntimeSearchService");
    expect(script).not.toContain("createSearchService(");
    expect(QUERIES).toHaveLength(QUERIES_PER_ROUND);
    expect(EXTRA_QUERIES).toHaveLength(STANDARD_ROUNDS - 1);
  });

  it("标准数据集 20 轮 × 5 条 = 100 条不同查询，流量构成与轮换顺序固定", () => {
    const dataset = buildStandardDataset();
    expect(dataset.version).toBe("timing-5x20-v1");
    expect(dataset.rounds).toBe(20);
    expect(dataset.queriesPerRound).toBe(5);
    expect(dataset.queries).toHaveLength(100);
    expect(new Set(dataset.queries.map((q) => q.query)).size).toBe(100);
    expect(new Set(dataset.queries.map((q) => q.requestId)).size).toBe(100);

    for (let round = 1; round <= 20; round++) {
      const list = dataset.queries.filter((q) => q.round === round);
      expect(list).toHaveLength(5);
      expect(list.filter((q) => q.language === "zh-CN" && !q.categories)).toHaveLength(2);
      expect(list.filter((q) => q.language === "en" && !q.categories)).toHaveLength(2);
      expect(list.filter((q) => q.categories === "news")).toHaveLength(1);
      expect(list.map((q) => q.column)).toEqual(
        Array.from({ length: 5 }, (_, slot) => (round - 1 + slot) % 5),
      );
    }
    expect(dataset.queries[0]).toMatchObject({
      queryId: "zh-quantum#1",
      requestId: "zh-quantum#1@slot0",
      query: "量子计算最新突破",
    });
    const round2Slot0 = dataset.queries.find((q) => q.round === 2 && q.slot === 0)!;
    expect(round2Slot0.columnId).toBe("zh-python-csv");
    expect(round2Slot0.query).toBe("Python 合并多个 Excel 文件");
  });

  it("数据集摘要稳定，轮数变化会改变摘要", () => {
    const a = buildStandardDataset();
    const b = buildStandardDataset();
    expect(a.digest).toBe(b.digest);
    expect(a.digest).toMatch(/^[0-9a-f]{64}$/);
    const partial = buildStandardDataset(2);
    expect(partial.queries).toHaveLength(10);
    expect(partial.digest).not.toBe(a.digest);
    expect(() => buildStandardDataset(0)).toThrow();
    expect(() => buildStandardDataset(21)).toThrow();
  });

  it("类别分组键归一化", () => {
    expect(categoryKey(undefined)).toBe("general");
    expect(categoryKey("general")).toBe("general");
    expect(categoryKey(" News ")).toBe("news");
    expect(categoryKey("images,general")).toBe("general+images");
  });
});

describe("脱敏与凭据保护", () => {
  it("配置树按键名脱敏并保留结构化配置", () => {
    const secret = "sk-live-secret-123456";
    const config = {
      search: {
        deepseek: { api_key: secret, enabled: false },
        max_results: 10,
      },
      gateway: { token: "gateway-token-secret" },
      extensions: {
        demo: {
          config: {
            api_key: "inline-secret",
            password: "p@ss",
            endpoint: "https://user:pass@example.com/api?token=abc&x=1",
            enabled: true,
          },
        },
      },
    };
    const redacted = redactValue(config, { secretValues: [secret] });
    expect(redacted.search.deepseek.api_key).toBe("[REDACTED]");
    expect(redacted.gateway.token).toBe("[REDACTED]");
    expect(redacted.extensions.demo.config.api_key).toBe("[REDACTED]");
    expect(redacted.extensions.demo.config.password).toBe("[REDACTED]");
    expect(redacted.extensions.demo.config.enabled).toBe(true);
    expect(redacted.extensions.demo.config.endpoint).not.toContain("user:pass");
    expect(redacted.extensions.demo.config.endpoint).not.toContain("token=abc");
    const text = JSON.stringify(redacted);
    expect(text).not.toContain(secret);
    expect(text).not.toContain("gateway-token-secret");
    expect(text).not.toContain("inline-secret");
  });

  it("错误文案与鉴权头中的 Bearer/密钥值被擦除", () => {
    const text = "upstream failed Authorization: Bearer abc.def.ghi; api_key=raw-key; secret=my-secret";
    const cleaned = redactString(text, ["raw-key"]);
    expect(cleaned).not.toContain("abc.def.ghi");
    expect(cleaned).not.toContain("raw-key");
    expect(cleaned).not.toContain("my-secret");
    expect(cleaned).toContain("[REDACTED]");
    const headers = sanitizeHeaders({
      Authorization: "Bearer secret",
      "X-Api-Key": "k",
      "Content-Type": "application/json",
    });
    expect(headers.Authorization).toBe("[REDACTED]");
    expect(headers["X-Api-Key"]).toBe("[REDACTED]");
    expect(headers["Content-Type"]).toBe("application/json");
  });

  it("密钥路径只记录是否配置，不写值", () => {
    const secretValues = collectSecretStrings({
      search: { deepseek: { api_key: "deepseek-secret" } },
      extensions: { demo: { token: "ext-secret" } },
    });
    expect(secretValues).toContain("deepseek-secret");
    expect(secretValues).toContain("ext-secret");
    const list = secretsConfiguredList({
      gateway: { token: "" },
      search: { deepseek: { api_key: "deepseek-secret" } },
      extensions: { demo: { token: "ext-secret" } },
    });
    expect(list).toEqual([
      { path: "extensions.demo.token", configured: true },
      { path: "gateway.token", configured: false },
      { path: "search.deepseek.api_key", configured: true },
    ]);
    expect(JSON.stringify(list)).not.toContain("deepseek-secret");
    expect(JSON.stringify(list)).not.toContain("ext-secret");
  });

  it("SearchMetrics 副本移除 query 正文但保留增量字段", () => {
    const metrics = {
      query: "完整查询词不应落盘",
      queueMs: 12,
      sourceMetrics: [{ sourceId: "gateway.upstream:deepseek", called: true }],
      criticalPath: { wallMs: 20 },
    };
    const stored = sanitizeMetricsForStorage(metrics, [])!;
    expect(stored.query).toBeUndefined();
    expect(stored.queueMs).toBe(12);
    expect(stored.sourceMetrics).toEqual(metrics.sourceMetrics);
    expect(stored.criticalPath).toEqual(metrics.criticalPath);
    expect(JSON.stringify(stored)).not.toContain("完整查询词不应落盘");
  });
});
