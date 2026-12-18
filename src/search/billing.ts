/** 无状态搜索用量：单次结果的校验/归一化与当次观测汇总（纯函数端口）。 */

export interface BillingUsage {
  unit: string;
  amount: number;
}

export interface BillingCost {
  currency: string;
  amount: number;
  estimated: boolean;
}

export interface NormalizedBilling {
  upstreamCalls?: number;
  usage?: BillingUsage[];
  cost?: BillingCost;
}

export interface BillingDiagnostic {
  field: string;
  code: string;
  sourceId?: string;
}

export interface NormalizedBillingResult {
  billing?: NormalizedBilling;
  diagnostics: BillingDiagnostic[];
}

export interface BillingObservation {
  sourceId: string;
  /** 同一请求内同一源的多次真实调用使用不同 callId 分别计量；缺省保持每源首次终态语义。 */
  callId?: string;
  called: boolean;
  terminal: boolean;
  outcome: string;
  /** 原始或已归一化的计费信息；显式零与缺项不混同。 */
  billing?: unknown;
  /** 已由执行器归一化时携带的原生诊断；提供后不再重复归一化 billing。 */
  billingDiagnostics?: readonly BillingDiagnostic[];
}

export interface BillingCoverage {
  totalSources: number;
  knownSources: number;
  complete: boolean;
  missingSources: string[];
  invalidSources: string[];
}

export interface BillingUpstreamCallsSummary {
  total: number;
  coveredSources: number;
  totalSources: number;
  complete: boolean;
}

export interface BillingUsageSummary {
  unit: string;
  amount: number;
  coveredSources: number;
  totalSources: number;
  complete: boolean;
}

export interface BillingCostSummary {
  currency: string;
  estimated: boolean;
  amount: number;
  coveredSources: number;
  totalSources: number;
  complete: boolean;
}

export interface BillingSummary {
  sourceCalls: number;
  upstreamCalls: BillingUpstreamCallsSummary;
  usage: BillingUsageSummary[];
  costs: BillingCostSummary[];
  coverage: BillingCoverage;
  diagnostics: BillingDiagnostic[];
}

type Check<T> = { ok: true; value: T } | { ok: false; code: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function checkLabel(value: unknown): Check<string> {
  if (typeof value !== "string") return { ok: false, code: "invalid_type" };
  if (value.trim().length === 0) return { ok: false, code: "empty" };
  return { ok: true, value };
}

function checkAmount(value: unknown): Check<number> {
  if (typeof value !== "number") return { ok: false, code: "invalid_type" };
  if (!Number.isFinite(value)) return { ok: false, code: "non_finite" };
  if (value < 0) return { ok: false, code: "negative" };
  return { ok: true, value: value === 0 ? 0 : value };
}

function checkUpstreamCalls(value: unknown): Check<number> {
  if (typeof value !== "number") return { ok: false, code: "invalid_type" };
  if (!Number.isFinite(value)) return { ok: false, code: "non_finite" };
  if (value < 0) return { ok: false, code: "negative" };
  if (!Number.isInteger(value)) return { ok: false, code: "not_integer" };
  if (value > Number.MAX_SAFE_INTEGER) return { ok: false, code: "out_of_range" };
  return { ok: true, value: value === 0 ? 0 : value };
}

function recordDiagnostic(
  diagnostics: BillingDiagnostic[],
  field: string,
  code: string,
): void {
  diagnostics.push({ field, code });
}

function checkRequiredLabel(
  record: Record<string, unknown>,
  key: string,
  field: string,
  diagnostics: BillingDiagnostic[],
): string | undefined {
  const raw = record[key];
  if (raw === undefined) {
    recordDiagnostic(diagnostics, field, "missing");
    return undefined;
  }
  const checked = checkLabel(raw);
  if (!checked.ok) {
    recordDiagnostic(diagnostics, field, checked.code);
    return undefined;
  }
  return checked.value;
}

function checkRequiredAmount(
  record: Record<string, unknown>,
  key: string,
  field: string,
  diagnostics: BillingDiagnostic[],
): number | undefined {
  const raw = record[key];
  if (raw === undefined) {
    recordDiagnostic(diagnostics, field, "missing");
    return undefined;
  }
  const checked = checkAmount(raw);
  if (!checked.ok) {
    recordDiagnostic(diagnostics, field, checked.code);
    return undefined;
  }
  return checked.value;
}

function normalizeCost(
  raw: unknown,
  diagnostics: BillingDiagnostic[],
): BillingCost | undefined {
  if (!isRecord(raw)) {
    recordDiagnostic(diagnostics, "billing.cost", "invalid_type");
    return undefined;
  }
  const currency = checkRequiredLabel(raw, "currency", "billing.cost.currency", diagnostics);
  const amount = checkRequiredAmount(raw, "amount", "billing.cost.amount", diagnostics);
  const estimated = checkRequiredEstimated(raw, diagnostics);
  if (currency === undefined || amount === undefined || estimated === undefined) return undefined;
  return { currency, amount, estimated };
}

function checkRequiredEstimated(
  record: Record<string, unknown>,
  diagnostics: BillingDiagnostic[],
): boolean | undefined {
  const raw = record.estimated;
  if (raw === undefined) {
    recordDiagnostic(diagnostics, "billing.cost.estimated", "missing");
    return undefined;
  }
  if (typeof raw !== "boolean") {
    recordDiagnostic(diagnostics, "billing.cost.estimated", "invalid_type");
    return undefined;
  }
  return raw;
}

function normalizeUsageItem(
  raw: unknown,
  index: number,
  diagnostics: BillingDiagnostic[],
): BillingUsage | undefined {
  if (!isRecord(raw)) {
    recordDiagnostic(diagnostics, `billing.usage[${index}]`, "invalid_type");
    return undefined;
  }
  const unit = checkRequiredLabel(raw, "unit", `billing.usage[${index}].unit`, diagnostics);
  const amount = checkRequiredAmount(raw, "amount", `billing.usage[${index}].amount`, diagnostics);
  if (unit === undefined || amount === undefined) return undefined;
  return { unit, amount };
}

function normalizeUsage(
  raw: unknown,
  diagnostics: BillingDiagnostic[],
): BillingUsage[] | undefined {
  if (!Array.isArray(raw)) {
    recordDiagnostic(diagnostics, "billing.usage", "invalid_type");
    return undefined;
  }
  const usage: BillingUsage[] = [];
  for (const [index, item] of raw.entries()) {
    const normalized = normalizeUsageItem(item, index, diagnostics);
    if (normalized) usage.push(normalized);
  }
  return usage.length > 0 ? usage : undefined;
}

function applyUpstreamCalls(
  raw: Record<string, unknown>,
  billing: NormalizedBilling,
  diagnostics: BillingDiagnostic[],
): void {
  if (raw.upstreamCalls === undefined) return;
  const checked = checkUpstreamCalls(raw.upstreamCalls);
  if (checked.ok) billing.upstreamCalls = checked.value;
  else recordDiagnostic(diagnostics, "billing.upstreamCalls", checked.code);
}

function applyUsage(
  raw: Record<string, unknown>,
  billing: NormalizedBilling,
  diagnostics: BillingDiagnostic[],
): void {
  if (raw.usage === undefined) return;
  const usage = normalizeUsage(raw.usage, diagnostics);
  if (usage) billing.usage = usage;
}

function applyCost(
  raw: Record<string, unknown>,
  billing: NormalizedBilling,
  diagnostics: BillingDiagnostic[],
): void {
  if (raw.cost === undefined) return;
  const cost = normalizeCost(raw.cost, diagnostics);
  if (cost) billing.cost = cost;
}

function normalizeBillingRecord(
  raw: Record<string, unknown>,
  diagnostics: BillingDiagnostic[],
): NormalizedBilling {
  const billing: NormalizedBilling = {};
  applyUpstreamCalls(raw, billing, diagnostics);
  applyUsage(raw, billing, diagnostics);
  applyCost(raw, billing, diagnostics);
  return billing;
}

/** 校验并归一化单个计费原值；旧字段不解释为已知用量。 */
export function normalizeBilling(raw: unknown): NormalizedBillingResult {
  if (raw === undefined) return { diagnostics: [] };
  const diagnostics: BillingDiagnostic[] = [];
  if (!isRecord(raw)) {
    recordDiagnostic(diagnostics, "billing", "invalid_type");
    return { diagnostics };
  }
  const billing = normalizeBillingRecord(raw, diagnostics);
  return Object.keys(billing).length > 0 ? { billing, diagnostics } : { diagnostics };
}

function addSourceId(diagnostic: BillingDiagnostic, sourceId: string): BillingDiagnostic {
  return diagnostic.sourceId === undefined
    ? { ...diagnostic, sourceId }
    : { field: diagnostic.field, code: diagnostic.code, sourceId: diagnostic.sourceId };
}

/** 归一化结果中的 billing 并移除非法计费；不改写原对象、不丢弃其他字段。 */
export function normalizeResultBilling<T extends { billing?: unknown }>(
  result: T,
  sourceId?: string,
): { result: T; diagnostics: BillingDiagnostic[] } {
  const { billing: raw, ...rest } = result;
  const normalized = normalizeBilling(raw);
  const diagnostics = sourceId
    ? normalized.diagnostics.map((item) => addSourceId(item, sourceId))
    : normalized.diagnostics;
  const next = normalized.billing ? { ...rest, billing: normalized.billing } : rest;
  return { result: next as T, diagnostics };
}

function observationKey(observation: BillingObservation): string {
  return `${observation.sourceId}\u0000${observation.callId ?? ""}`;
}

function uniqueCountedObservations(
  observations: readonly BillingObservation[],
): BillingObservation[] {
  const counted: BillingObservation[] = [];
  const seen = new Set<string>();
  for (const observation of observations) {
    if (!observation.called || !observation.terminal) continue;
    const key = observationKey(observation);
    if (seen.has(key)) continue;
    seen.add(key);
    counted.push(observation);
  }
  return counted;
}

interface ResolvedObservationBilling {
  billing?: NormalizedBilling;
  diagnostics: BillingDiagnostic[];
}

function resolveObservationBilling(observation: BillingObservation): ResolvedObservationBilling {
  const provided = observation.billingDiagnostics;
  if (provided !== undefined) {
    return {
      billing: observation.billing as NormalizedBilling | undefined,
      diagnostics: provided.map((item) => addSourceId(item, observation.sourceId)),
    };
  }
  const normalized = normalizeBilling(observation.billing);
  return {
    billing: normalized.billing,
    diagnostics: normalized.diagnostics.map((item) => addSourceId(item, observation.sourceId)),
  };
}

function hasKnownBilling(billing: NormalizedBilling): boolean {
  if (billing.upstreamCalls !== undefined) return true;
  if (billing.cost !== undefined) return true;
  return (billing.usage?.length ?? 0) > 0;
}

interface AggregateState {
  knownSources: number;
  upstreamTotal: number;
  upstreamCovered: number;
  usage: Map<string, { amount: number; covered: number }>;
  costs: Map<string, { currency: string; estimated: boolean; amount: number; covered: number }>;
  missing: Set<string>;
  invalid: Set<string>;
  diagnostics: BillingDiagnostic[];
}

function createAggregateState(): AggregateState {
  return {
    knownSources: 0,
    upstreamTotal: 0,
    upstreamCovered: 0,
    usage: new Map(),
    costs: new Map(),
    missing: new Set(),
    invalid: new Set(),
    diagnostics: [],
  };
}

function addUpstream(state: AggregateState, billing: NormalizedBilling): void {
  if (billing.upstreamCalls === undefined) return;
  state.upstreamTotal += billing.upstreamCalls;
  state.upstreamCovered += 1;
}

function addUsage(state: AggregateState, billing: NormalizedBilling): void {
  if (!billing.usage?.length) return;
  const perUnit = new Map<string, number>();
  for (const item of billing.usage) {
    perUnit.set(item.unit, (perUnit.get(item.unit) ?? 0) + item.amount);
  }
  for (const [unit, amount] of perUnit) {
    const entry = state.usage.get(unit) ?? { amount: 0, covered: 0 };
    entry.amount += amount;
    entry.covered += 1;
    state.usage.set(unit, entry);
  }
}

function costKey(currency: string, estimated: boolean): string {
  return `${currency}\u0000${estimated ? "1" : "0"}`;
}

function addCost(state: AggregateState, billing: NormalizedBilling): void {
  const cost = billing.cost;
  if (!cost) return;
  const key = costKey(cost.currency, cost.estimated);
  const entry = state.costs.get(key) ?? {
    currency: cost.currency,
    estimated: cost.estimated,
    amount: 0,
    covered: 0,
  };
  entry.amount += cost.amount;
  entry.covered += 1;
  state.costs.set(key, entry);
}

function accumulateObservation(observation: BillingObservation, state: AggregateState): void {
  const resolved = resolveObservationBilling(observation);
  if (resolved.diagnostics.length > 0) {
    state.invalid.add(observation.sourceId);
    state.diagnostics.push(...resolved.diagnostics);
  }
  const billing = resolved.billing;
  if (!billing || !hasKnownBilling(billing)) {
    if (resolved.diagnostics.length === 0) state.missing.add(observation.sourceId);
    return;
  }
  state.knownSources += 1;
  addUpstream(state, billing);
  addUsage(state, billing);
  addCost(state, billing);
}

function compareText(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

function buildUsageSummaries(
  state: AggregateState,
  totalSources: number,
): BillingUsageSummary[] {
  return [...state.usage.entries()]
    .map(([unit, entry]) => ({
      unit,
      amount: entry.amount,
      coveredSources: entry.covered,
      totalSources,
      complete: entry.covered === totalSources,
    }))
    .sort((a, b) => compareText(a.unit, b.unit));
}

function compareCosts(
  a: { currency: string; estimated: boolean },
  b: { currency: string; estimated: boolean },
): number {
  const byCurrency = compareText(a.currency, b.currency);
  if (byCurrency !== 0) return byCurrency;
  if (a.estimated === b.estimated) return 0;
  return a.estimated ? 1 : -1;
}

function buildCostSummaries(
  state: AggregateState,
  totalSources: number,
): BillingCostSummary[] {
  return [...state.costs.values()]
    .map((entry) => ({
      currency: entry.currency,
      estimated: entry.estimated,
      amount: entry.amount,
      coveredSources: entry.covered,
      totalSources,
      complete: entry.covered === totalSources,
    }))
    .sort(compareCosts);
}

/** 汇总本次请求的源级观测：只取首次终态，缺失不等于零，按源校验一次并记录覆盖。 */
export function aggregateBilling(observations: readonly BillingObservation[]): BillingSummary {
  const counted = uniqueCountedObservations(observations);
  const state = createAggregateState();
  for (const observation of counted) accumulateObservation(observation, state);
  const totalSources = counted.length;
  return {
    sourceCalls: totalSources,
    upstreamCalls: {
      total: state.upstreamTotal,
      coveredSources: state.upstreamCovered,
      totalSources,
      complete: state.upstreamCovered === totalSources,
    },
    usage: buildUsageSummaries(state, totalSources),
    costs: buildCostSummaries(state, totalSources),
    coverage: {
      totalSources,
      knownSources: state.knownSources,
      complete: state.knownSources === totalSources,
      missingSources: [...state.missing].sort(compareText),
      invalidSources: [...state.invalid].sort(compareText),
    },
    diagnostics: state.diagnostics,
  };
}
