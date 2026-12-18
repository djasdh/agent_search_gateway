import { describe, expect, it } from "vitest";
import {
  aggregateBilling,
  normalizeBilling,
  normalizeResultBilling,
  type BillingObservation,
  type NormalizedBilling,
} from "../src/search/billing.js";
import {
  classifySourceError,
  type SourceErrorCategory,
  type SourceErrorClassification,
  type SourceErrorFacts,
} from "../src/search/source-error.js";

const PUBLIC_CODES: Record<SourceErrorCategory, string | undefined> = {
  invalid_request: "SEARCH_INVALID",
  authentication: "SEARCH_AUTH_REQUIRED",
  permission_denied: "SEARCH_AUTH_REQUIRED",
  rate_limited: "SEARCH_UPSTREAM",
  quota_exhausted: "SEARCH_UPSTREAM",
  timeout: "SEARCH_TIMEOUT",
  cancelled: undefined,
  network: "SEARCH_UPSTREAM",
  unsupported: "SEARCH_UPSTREAM",
  unavailable: "SEARCH_UPSTREAM",
  protocol_error: "SEARCH_UPSTREAM",
  invalid_response: "SEARCH_UPSTREAM",
  unknown: "SEARCH_UPSTREAM",
};

const STATUS_CATEGORY: Record<number, SourceErrorCategory> = {
  401: "authentication",
  403: "permission_denied",
  408: "timeout",
  429: "rate_limited",
  500: "unavailable",
  502: "unavailable",
  503: "unavailable",
  504: "timeout",
};

function requireTerminal(result: SourceErrorClassification) {
  if (!result.terminal) throw new Error("期望终态错误分类");
  return result;
}

function terminalOf(facts: unknown) {
  const result = classifySourceError(facts);
  expect(result.terminal).toBe(true);
  return requireTerminal(result);
}

interface CategoryCase {
  facts: SourceErrorFacts;
  publicCode: string | undefined;
}

const CATEGORY_CASES: Record<SourceErrorCategory, CategoryCase> = {
  invalid_request: { facts: { evidence: "invalid_request" }, publicCode: PUBLIC_CODES.invalid_request },
  authentication: { facts: { status: 401 }, publicCode: PUBLIC_CODES.authentication },
  permission_denied: { facts: { status: 403 }, publicCode: PUBLIC_CODES.permission_denied },
  rate_limited: { facts: { status: 429, retryAfterMs: 30000 }, publicCode: PUBLIC_CODES.rate_limited },
  quota_exhausted: { facts: { status: 402, evidence: "quota_exhausted" }, publicCode: PUBLIC_CODES.quota_exhausted },
  timeout: { facts: { status: 408 }, publicCode: PUBLIC_CODES.timeout },
  cancelled: { facts: { cancelled: true }, publicCode: PUBLIC_CODES.cancelled },
  network: { facts: { evidence: "network", networkStage: "tls" }, publicCode: PUBLIC_CODES.network },
  unsupported: { facts: { evidence: "unsupported" }, publicCode: PUBLIC_CODES.unsupported },
  unavailable: { facts: { status: 503 }, publicCode: PUBLIC_CODES.unavailable },
  protocol_error: { facts: { status: 200, evidence: "protocol_error" }, publicCode: PUBLIC_CODES.protocol_error },
  invalid_response: { facts: { evidence: "invalid_response" }, publicCode: PUBLIC_CODES.invalid_response },
  unknown: { facts: { status: 418 }, publicCode: PUBLIC_CODES.unknown },
};

interface PriorityCase {
  name: string;
  facts: unknown;
  category: SourceErrorCategory;
  publicCode: string | undefined;
}

const PRIORITY_CASES: PriorityCase[] = [
  { name: "HTTP 200 不覆盖业务失败", facts: { status: 200, evidence: "quota_exhausted" }, category: "quota_exhausted", publicCode: "SEARCH_UPSTREAM" },
  { name: "429 明确额度证据", facts: { status: 429, evidence: "quota_exhausted", retryable: false }, category: "quota_exhausted", publicCode: "SEARCH_UPSTREAM" },
  { name: "仅 402 不推断额度", facts: { status: 402 }, category: "unknown", publicCode: "SEARCH_UPSTREAM" },
  { name: "仅 429 判为限流", facts: { status: 429 }, category: "rate_limited", publicCode: "SEARCH_UPSTREAM" },
  { name: "上游 400 不归咎调用者", facts: { status: 400 }, category: "unknown", publicCode: "SEARCH_UPSTREAM" },
  { name: "上游 422 不归咎调用者", facts: { status: 422 }, category: "unknown", publicCode: "SEARCH_UPSTREAM" },
  { name: "403 无更具体证据为权限不足", facts: { status: 403 }, category: "permission_denied", publicCode: "SEARCH_AUTH_REQUIRED" },
  { name: "403 明确鉴权失效", facts: { status: 403, evidence: "authentication" }, category: "authentication", publicCode: "SEARCH_AUTH_REQUIRED" },
  { name: "404 明确工具不存在", facts: { status: 404, evidence: "unsupported" }, category: "unsupported", publicCode: "SEARCH_UPSTREAM" },
  { name: "200 明确协议错误", facts: { status: 200, evidence: "protocol_error" }, category: "protocol_error", publicCode: "SEARCH_UPSTREAM" },
  { name: "期限到达优先迟到鉴权失败", facts: { deadlineReached: true, evidence: "authentication", status: 401 }, category: "timeout", publicCode: "SEARCH_TIMEOUT" },
  { name: "调用者取消优先期限与失败", facts: { cancelled: true, deadlineReached: true, status: 503 }, category: "cancelled", publicCode: undefined },
  { name: "无证据安全兜底", facts: {}, category: "unknown", publicCode: "SEARCH_UPSTREAM" },
];

const INVALID_STATUSES: unknown[] = [
  -1, 0, 99, 600, 100.5, Number.NaN, Number.POSITIVE_INFINITY,
  Number.NEGATIVE_INFINITY, "429", null, {}, true,
];

const VALID_RETRY_AFTER: number[] = [0, 0.5, 30000, Number.MAX_SAFE_INTEGER];
const INVALID_RETRY_AFTER: unknown[] = [-1, -0.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, "30", null, true];

const RETRYABLE_CASES: Array<[unknown, boolean | undefined]> = [
  [true, true], [false, false], ["true", undefined], [1, undefined], [null, undefined],
];

const INVALID_UPSTREAM_CODES: unknown[] = [
  "", "   ", "A".repeat(65), "Bearer secret", "/etc/passwd", "line1\nline2", "code with space", 123, null,
];

const INVALID_SOURCE_IDS: unknown[] = ["", "   ", 123, null];

const INVALID_NETWORK_STAGES: unknown[] = ["", "a".repeat(40), "../tls", "tls stage", 123, null];

const INVALID_FACTS: unknown[] = [null, undefined, "x", 42, [], true];

const INVALID_BILLING_CASES: Array<[unknown, string, string]> = [
  [null, "billing", "invalid_type"],
  ["x", "billing", "invalid_type"],
  [[], "billing", "invalid_type"],
  [{ upstreamCalls: -1 }, "billing.upstreamCalls", "negative"],
  [{ upstreamCalls: 1.5 }, "billing.upstreamCalls", "not_integer"],
  [{ upstreamCalls: Number.NaN }, "billing.upstreamCalls", "non_finite"],
  [{ upstreamCalls: Number.POSITIVE_INFINITY }, "billing.upstreamCalls", "non_finite"],
  [{ upstreamCalls: Number.MAX_SAFE_INTEGER + 1 }, "billing.upstreamCalls", "out_of_range"],
  [{ upstreamCalls: "1" }, "billing.upstreamCalls", "invalid_type"],
  [{ upstreamCalls: null }, "billing.upstreamCalls", "invalid_type"],
  [{ usage: "x" }, "billing.usage", "invalid_type"],
  [{ cost: [] }, "billing.cost", "invalid_type"],
  [{ cost: { currency: "", amount: 1, estimated: false } }, "billing.cost.currency", "empty"],
  [{ cost: { currency: "USD", amount: Number.NaN, estimated: false } }, "billing.cost.amount", "non_finite"],
  [{ cost: { currency: "USD", amount: -1, estimated: false } }, "billing.cost.amount", "negative"],
  [{ cost: { currency: "USD", amount: 1 } }, "billing.cost.estimated", "missing"],
  [{ cost: { currency: "USD", amount: 1, estimated: "yes" } }, "billing.cost.estimated", "invalid_type"],
];

function expectStatusClassification(status: number): void {
  const result = classifySourceError({ status });
  if (status < 400) {
    expect(result).toEqual({ terminal: false, status });
    return;
  }
  const terminal = requireTerminal(result);
  expect(terminal.category).toBe(STATUS_CATEGORY[status] ?? "unknown");
  expect(terminal.publicCode).toBe(PUBLIC_CODES[terminal.category]);
  expect(terminal.status).toBe(status);
}

function expectDiagnostic(raw: unknown, field: string, code: string): void {
  const result = normalizeBilling(raw);
  expect(result.billing).toBeUndefined();
  expect(result.diagnostics).toEqual(expect.arrayContaining([
    expect.objectContaining({ field, code }),
  ]));
}

describe("无状态搜索契约：错误分类纯函数端口", () => {
  it("穷尽标准错误类别，每类均有非空案例和公开码", () => {
    const entries = Object.entries(CATEGORY_CASES) as Array<[SourceErrorCategory, CategoryCase]>;
    expect(entries).toHaveLength(13);
    for (const [category, item] of entries) {
      const result = terminalOf(item.facts);
      expect(result.category).toBe(category);
      expect(result.publicCode).toBe(item.publicCode);
    }
  });

  it("状态 100..599 全部得到分类或明确非终态", () => {
    for (let status = 100; status <= 599; status += 1) {
      expectStatusClassification(status);
    }
  });

  it("本地终态与已验证证据优先，HTTP 200 与 4xx 不猜测", () => {
    for (const item of PRIORITY_CASES) {
      const result = terminalOf(item.facts);
      expect(result.category).toBe(item.category);
      expect(result.publicCode).toBe(item.publicCode);
    }
  });

  it("保留可信来源、可用状态与有界脱敏字段，不复制原始响应/凭据/路径/堆栈", () => {
    const validCode = "A".repeat(64);
    const result = terminalOf({
      evidence: "network",
      sourceId: "gateway.search:exa",
      upstreamCode: validCode,
      networkStage: "tls",
      status: 502,
      retryAfterMs: 1000,
      retryable: true,
      message: "Bearer raw-secret-token",
      body: "raw response body",
      path: "/etc/passwd",
      stack: "Error: at /etc/passwd:1:1",
    });
    expect(result.sourceId).toBe("gateway.search:exa");
    expect(result.upstreamCode).toBe(validCode);
    expect(result.networkStage).toBe("tls");
    expect(result.status).toBe(502);
    expect(result.retryAfterMs).toBe(1000);
    expect(result.retryable).toBe(true);
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain("raw-secret-token");
    expect(serialized).not.toContain("raw response body");
    expect(serialized).not.toContain("/etc/passwd");
    expect(Object.keys(result).sort()).toEqual([
      "category", "networkStage", "publicCode", "retryAfterMs",
      "retryable", "sourceId", "status", "terminal", "upstreamCode",
    ]);
  });

  it("状态码边界与非法值不抛错，非法状态不记录", () => {
    for (const status of INVALID_STATUSES) {
      const result = terminalOf({ status });
      expect(result.category).toBe("unknown");
      expect(result.status).toBeUndefined();
    }
    const withEvidence = terminalOf({ status: 600, evidence: "rate_limited" });
    expect(withEvidence.category).toBe("rate_limited");
    expect(withEvidence.status).toBeUndefined();
    const http200 = terminalOf({ status: 200, evidence: "quota_exhausted" });
    expect(http200.status).toBe(200);
  });

  it("等待时间与可重试提示只保留明确合法值", () => {
    for (const retryAfterMs of VALID_RETRY_AFTER) {
      const result = terminalOf({ status: 429, retryAfterMs });
      expect(result.retryAfterMs).toBe(retryAfterMs);
    }
    for (const retryAfterMs of INVALID_RETRY_AFTER) {
      const result = terminalOf({ status: 429, retryAfterMs });
      expect(result.retryAfterMs).toBeUndefined();
    }
    for (const [value, expected] of RETRYABLE_CASES) {
      const result = terminalOf({ status: 429, retryable: value });
      expect(result.retryable).toBe(expected);
    }
  });

  it("上游代码、来源 ID、网络阶段与非法事实边界安全忽略", () => {
    for (const upstreamCode of INVALID_UPSTREAM_CODES) {
      const result = terminalOf({ evidence: "network", upstreamCode });
      expect(result.upstreamCode).toBeUndefined();
    }
    for (const sourceId of INVALID_SOURCE_IDS) {
      const result = terminalOf({ evidence: "timeout", sourceId });
      expect(result.sourceId).toBeUndefined();
    }
    for (const networkStage of INVALID_NETWORK_STAGES) {
      const result = terminalOf({ evidence: "network", networkStage });
      expect(result.networkStage).toBeUndefined();
    }
    const nonNetwork = terminalOf({ evidence: "timeout", networkStage: "tls" });
    expect(nonNetwork.networkStage).toBeUndefined();
    const invalidEvidence = terminalOf({ evidence: "teapot", status: 500 });
    expect(invalidEvidence.category).toBe("unavailable");
    const truthyBooleans = classifySourceError({ cancelled: "yes", deadlineReached: 1, status: 200 });
    expect(truthyBooleans).toEqual({ terminal: false, status: 200 });
    for (const facts of INVALID_FACTS) {
      const result = terminalOf(facts);
      expect(result.category).toBe("unknown");
      expect(result.publicCode).toBe("SEARCH_UPSTREAM");
    }
  });
});

describe("无状态搜索契约：计费纯函数端口", () => {
  it("缺项不等于零，显式零与有限边界完整保留", () => {
    const missing = normalizeBilling(undefined);
    expect(missing.billing).toBeUndefined();
    expect(missing.diagnostics).toEqual([]);
    const zero: NormalizedBilling = {
      upstreamCalls: 0,
      usage: [{ unit: "requests", amount: 0 }],
      cost: { currency: "USD", amount: 0, estimated: false },
    };
    expect(normalizeBilling(zero)).toEqual({ billing: zero, diagnostics: [] });
    const max = normalizeBilling({
      upstreamCalls: Number.MAX_SAFE_INTEGER,
      usage: [{ unit: "bytes", amount: Number.MAX_VALUE }],
      cost: { currency: "JPY", amount: Number.MAX_SAFE_INTEGER, estimated: true },
    });
    expect(max.billing).toEqual({
      upstreamCalls: Number.MAX_SAFE_INTEGER,
      usage: [{ unit: "bytes", amount: Number.MAX_VALUE }],
      cost: { currency: "JPY", amount: Number.MAX_SAFE_INTEGER, estimated: true },
    });
    expect(max.diagnostics).toEqual([]);
  });

  it("非法结构与数值不入账并逐字段记录诊断", () => {
    for (const [raw, field, code] of INVALID_BILLING_CASES) {
      expectDiagnostic(raw, field, code);
    }
  });

  it("非法用量只丢非法项，合法计费项保留且不丢弃合法候选", () => {
    const rawBilling = {
      upstreamCalls: 1,
      usage: [
        { unit: "credits", amount: 2 },
        { unit: "", amount: 5 },
        { unit: "credits", amount: -1 },
        { unit: "tokens", amount: Number.POSITIVE_INFINITY },
        { unit: "files", amount: "3" },
        { unit: 42, amount: 1 },
        { unit: "ok", amount: 0 },
      ],
      cost: { currency: "USD", amount: 1.5, estimated: true },
    };
    const normalizedBilling = {
      upstreamCalls: 1,
      usage: [{ unit: "credits", amount: 2 }, { unit: "ok", amount: 0 }],
      cost: { currency: "USD", amount: 1.5, estimated: true },
    };
    const normalized = normalizeBilling(rawBilling);
    expect(normalized.billing).toEqual(normalizedBilling);
    expect(normalized.diagnostics).toHaveLength(5);
    expect(normalized.diagnostics).toEqual(expect.arrayContaining([
      expect.objectContaining({ field: "billing.usage[1].unit", code: "empty" }),
      expect.objectContaining({ field: "billing.usage[2].amount", code: "negative" }),
      expect.objectContaining({ field: "billing.usage[3].amount", code: "non_finite" }),
      expect.objectContaining({ field: "billing.usage[4].amount", code: "invalid_type" }),
      expect.objectContaining({ field: "billing.usage[5].unit", code: "invalid_type" }),
    ]));

    const candidates = [
      { ref: "web@https://example.com/a", text: "合法正文" },
      { ref: "web@https://example.com/b", text: "另一条", score: 0.5 },
    ];
    const sourceResult = {
      ok: true as const,
      results: candidates,
      latencyMs: 12,
      display: { corrections: ["keep"] },
      billing: rawBilling,
    };
    const snapshot = JSON.stringify(sourceResult);
    const result = normalizeResultBilling(sourceResult);
    expect(result.result).toEqual({
      ok: true,
      results: candidates,
      latencyMs: 12,
      display: { corrections: ["keep"] },
      billing: normalizedBilling,
    });
    expect(result.diagnostics).toHaveLength(5);
    expect(JSON.stringify(sourceResult)).toBe(snapshot);

    const invalidOnly = {
      ok: true as const,
      results: [{ ref: "web@https://example.com/c", text: "仍交付" }],
      latencyMs: 3,
      billing: { cost: { currency: "USD", amount: -1, estimated: false } },
    };
    const kept = normalizeResultBilling(invalidOnly);
    expect(kept.result).toEqual({ ok: true, results: invalidOnly.results, latencyMs: 3 });
    expect(kept.result).not.toHaveProperty("billing");
    expect(kept.diagnostics).toEqual([
      expect.objectContaining({ field: "billing.cost.amount", code: "negative" }),
    ]);
  });

  it("旧计费字段不被解释为已知用量", () => {
    const legacy = normalizeBilling({
      calls: 1, billedCalls: 2, estimatedCostUsd: 0.01, billingKnown: true,
    });
    expect(legacy.billing).toBeUndefined();
    expect(legacy.diagnostics).toEqual([]);
  });

  it("T5：调用次数与上游次数分列，失败带费，零与未知区分且覆盖不完整", () => {
    const observations: BillingObservation[] = [
      { sourceId: "no-report", called: true, terminal: true, outcome: "success" },
      {
        sourceId: "zero", called: true, terminal: true, outcome: "success",
        billing: {
          upstreamCalls: 0,
          usage: [{ unit: "requests", amount: 0 }],
          cost: { currency: "USD", amount: 0, estimated: false },
        },
      },
      {
        sourceId: "failed", called: true, terminal: true, outcome: "failed",
        billing: { usage: [{ unit: "credits", amount: 2 }] },
      },
    ];
    expect(aggregateBilling(observations)).toEqual({
      sourceCalls: 3,
      upstreamCalls: { total: 0, coveredSources: 1, totalSources: 3, complete: false },
      usage: [
        { unit: "credits", amount: 2, coveredSources: 1, totalSources: 3, complete: false },
        { unit: "requests", amount: 0, coveredSources: 1, totalSources: 3, complete: false },
      ],
      costs: [
        { currency: "USD", estimated: false, amount: 0, coveredSources: 1, totalSources: 3, complete: false },
      ],
      coverage: {
        totalSources: 3, knownSources: 2, complete: false,
        missingSources: ["no-report"], invalidSources: [],
      },
      diagnostics: [],
    });
  });

  it("只按同单位、同币种、同实报/估算口径汇总并标注分组覆盖", () => {
    const observations: BillingObservation[] = [
      {
        sourceId: "s1", called: true, terminal: true, outcome: "success",
        billing: {
          usage: [{ unit: "credits", amount: 1 }],
          cost: { currency: "USD", amount: 1, estimated: false },
        },
      },
      {
        sourceId: "s2", called: true, terminal: true, outcome: "success",
        billing: {
          usage: [{ unit: "credits", amount: 2 }],
          cost: { currency: "USD", amount: 2, estimated: false },
        },
      },
      {
        sourceId: "s3", called: true, terminal: true, outcome: "success",
        billing: {
          usage: [{ unit: "tokens", amount: 10 }],
          cost: { currency: "USD", amount: 3, estimated: true },
        },
      },
      {
        sourceId: "s4", called: true, terminal: true, outcome: "success",
        billing: {
          usage: [{ unit: "credits", amount: 0.5 }],
          cost: { currency: "EUR", amount: 4, estimated: false },
        },
      },
    ];
    const summary = aggregateBilling(observations);
    expect(summary.sourceCalls).toBe(4);
    expect(summary.upstreamCalls).toEqual({ total: 0, coveredSources: 0, totalSources: 4, complete: false });
    expect(summary.usage).toEqual([
      { unit: "credits", amount: 3.5, coveredSources: 3, totalSources: 4, complete: false },
      { unit: "tokens", amount: 10, coveredSources: 1, totalSources: 4, complete: false },
    ]);
    expect(summary.costs).toEqual([
      { currency: "EUR", estimated: false, amount: 4, coveredSources: 1, totalSources: 4, complete: false },
      { currency: "USD", estimated: false, amount: 3, coveredSources: 2, totalSources: 4, complete: false },
      { currency: "USD", estimated: true, amount: 3, coveredSources: 1, totalSources: 4, complete: false },
    ]);
    expect(summary.coverage).toEqual({
      totalSources: 4, knownSources: 4, complete: true,
      missingSources: [], invalidSources: [],
    });
  });

  it("聚合按源记录非法用量诊断，只入账合法部分并排除未调用源", () => {
    const summary = aggregateBilling([
      {
        sourceId: "partial", called: true, terminal: true, outcome: "success",
        billing: {
          upstreamCalls: 1,
          usage: [{ unit: "credits", amount: 1 }, { unit: "credits", amount: -5 }],
          cost: { currency: "USD", amount: 2, estimated: true },
        },
      },
      {
        sourceId: "bad", called: true, terminal: true, outcome: "failed",
        billing: { cost: { currency: "USD", amount: Number.NaN, estimated: false } },
      },
      {
        sourceId: "skipped", called: false, terminal: true, outcome: "success",
        billing: { usage: [{ unit: "credits", amount: 999 }] },
      },
    ]);
    expect(summary.sourceCalls).toBe(2);
    expect(summary.upstreamCalls).toEqual({ total: 1, coveredSources: 1, totalSources: 2, complete: false });
    expect(summary.usage).toEqual([
      { unit: "credits", amount: 1, coveredSources: 1, totalSources: 2, complete: false },
    ]);
    expect(summary.costs).toEqual([
      { currency: "USD", estimated: true, amount: 2, coveredSources: 1, totalSources: 2, complete: false },
    ]);
    expect(summary.coverage).toEqual({
      totalSources: 2, knownSources: 1, complete: false,
      missingSources: [], invalidSources: ["bad", "partial"],
    });
    expect(summary.diagnostics).toHaveLength(2);
    expect(summary.diagnostics).toEqual(expect.arrayContaining([
      expect.objectContaining({ sourceId: "partial", field: "billing.usage[1].amount", code: "negative" }),
      expect.objectContaining({ sourceId: "bad", field: "billing.cost.amount", code: "non_finite" }),
    ]));
  });

  it("取消不推断免费，失败可带费用且仍计源调用", () => {
    const cancelled = aggregateBilling([
      { sourceId: "cancel", called: true, terminal: true, outcome: "cancelled" },
    ]);
    expect(cancelled.sourceCalls).toBe(1);
    expect(cancelled.upstreamCalls).toEqual({ total: 0, coveredSources: 0, totalSources: 1, complete: false });
    expect(cancelled.usage).toEqual([]);
    expect(cancelled.costs).toEqual([]);
    expect(cancelled.coverage).toEqual({
      totalSources: 1, knownSources: 0, complete: false,
      missingSources: ["cancel"], invalidSources: [],
    });
    const failed = aggregateBilling([
      {
        sourceId: "fail", called: true, terminal: true, outcome: "failed",
        billing: { cost: { currency: "USD", amount: 2, estimated: false } },
      },
    ]);
    expect(failed.sourceCalls).toBe(1);
    expect(failed.costs).toEqual([
      { currency: "USD", estimated: false, amount: 2, coveredSources: 1, totalSources: 1, complete: true },
    ]);
  });

  it("非终态与终态后的迟到重复回包不重复计量", () => {
    const observations: BillingObservation[] = [
      {
        sourceId: "s", called: true, terminal: false, outcome: "success",
        billing: { usage: [{ unit: "credits", amount: 99 }] },
      },
      {
        sourceId: "s", called: true, terminal: true, outcome: "success",
        billing: {
          upstreamCalls: 1,
          usage: [{ unit: "credits", amount: 1 }],
          cost: { currency: "USD", amount: 1, estimated: false },
        },
      },
      {
        sourceId: "s", called: true, terminal: true, outcome: "failed",
        billing: {
          usage: [{ unit: "credits", amount: 1 }],
          cost: { currency: "USD", amount: 1, estimated: false },
        },
      },
      {
        sourceId: "t", called: true, terminal: true, outcome: "success",
        billing: { usage: [{ unit: "credits", amount: 2 }] },
      },
    ];
    const summary = aggregateBilling(observations);
    expect(summary.sourceCalls).toBe(2);
    expect(summary.upstreamCalls).toEqual({ total: 1, coveredSources: 1, totalSources: 2, complete: false });
    expect(summary.usage).toEqual([
      { unit: "credits", amount: 3, coveredSources: 2, totalSources: 2, complete: true },
    ]);
    expect(summary.costs).toEqual([
      { currency: "USD", estimated: false, amount: 1, coveredSources: 1, totalSources: 2, complete: false },
    ]);
    expect(summary.coverage).toEqual({
      totalSources: 2, knownSources: 2, complete: true,
      missingSources: [], invalidSources: [],
    });
    expect(summary.diagnostics).toEqual([]);
  });

  it("同名源在两次请求间不累计，重复汇总与输入均保持独立", () => {
    const inputA: BillingObservation[] = [{
      sourceId: "s", called: true, terminal: true, outcome: "success",
      billing: {
        usage: [{ unit: "credits", amount: 1 }],
        cost: { currency: "USD", amount: 1, estimated: false },
      },
    }];
    const inputB: BillingObservation[] = [{
      sourceId: "s", called: true, terminal: true, outcome: "success",
      billing: {
        usage: [{ unit: "credits", amount: 2 }],
        cost: { currency: "USD", amount: 2, estimated: false },
      },
    }];
    const snapshotA = JSON.stringify(inputA);
    const summaryA = aggregateBilling(inputA);
    const summaryB = aggregateBilling(inputB);
    const summaryAgain = aggregateBilling(inputA);
    expect(summaryA.usage[0]!.amount).toBe(1);
    expect(summaryB.usage[0]!.amount).toBe(2);
    expect(summaryAgain).toEqual(summaryA);
    expect(JSON.stringify(inputA)).toBe(snapshotA);
  });

  it("空请求汇总为空且无虚假覆盖", () => {
    expect(aggregateBilling([])).toEqual({
      sourceCalls: 0,
      upstreamCalls: { total: 0, coveredSources: 0, totalSources: 0, complete: true },
      usage: [],
      costs: [],
      coverage: {
        totalSources: 0, knownSources: 0, complete: true,
        missingSources: [], invalidSources: [],
      },
      diagnostics: [],
    });
  });
});
