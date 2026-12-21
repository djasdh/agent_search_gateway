/**
 * DeepSeek 通用搜索上游客户端。
 *
 * 两种模式：
 * - `raw`：POST /search，官方 rerank_score 只用于源内排序 / min_score；
 * - `harness`：模拟 DeepSeek Harness 的 Messages + `deepseek_web_search` 工具，
 *   无原始分，结果按返回顺序交给融合层做名次归一化。
 *
 * 所有失败都返回结构化错误，不抛裸异常。
 */

import type { GatewayBillingInfo, GatewaySearchError, GatewaySearchResult } from "../engines/provider.js";
import { normalizeUrlKey, webSearchResult, type WebHit } from "../engines/web.js";
import { isAbortLikeError } from "../utils/timeout.js";
import { createDeadline, parseRetryAfter } from "../engines/native/shared.js";

/** DeepSeek Search API 单次请求与本地候选的计数上限。 */
export const DEEPSEEK_MAX_LIMIT = 50;

function resolveDeepSeekLimit(limit: number): number {
  if (!Number.isFinite(limit)) return 1;
  return Math.max(1, Math.min(Math.floor(limit), DEEPSEEK_MAX_LIMIT));
}

export interface DeepSeekRawOptions {
  baseUrl: string;
  apiKey: string;
  timeoutMs: number;
  limit: number;
  needContent: boolean;
  localization: string;
  minScore?: number;
  signal?: AbortSignal;
}

export interface DeepSeekHarnessOptions {
  baseUrl: string;
  apiKey: string;
  timeoutMs: number;
  limit: number;
  model: string;
  maxTokens: number;
  apiVersion: string;
  signal?: AbortSignal;
}

interface RawItem {
  rerank_score?: number;
  title?: string | null;
  url?: string;
  snippet?: string;
  summary?: string;
  content?: string;
  site_name?: string | null;
  site_icon?: string | null;
  date?: string | null;
  authority?: number;
}

interface RawResponse {
  results?: RawItem[];
  [key: string]: unknown;
}

interface HarnessResponse {
  content?: unknown[];
  stop_reason?: string | null;
  [key: string]: unknown;
}

type JsonObject = Record<string, unknown>;

function optionalString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function joinUrl(baseUrl: string, path: string): string {
  return `${baseUrl.replace(/\/+$/, "")}${path}`;
}

function truncateChars(value: string, max: number): string {
  return Array.from(value).slice(0, max).join("");
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function hostnameOf(url: string): string | undefined {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return undefined;
  }
}

type FailureFields = Partial<Pick<
  GatewaySearchError,
  "category" | "status" | "upstreamCode" | "retryable" | "retryAfterMs" | "quotaExhausted" | "source"
>>;

/** 官方按请求计量；DeepSeek 搜索预算单位为 requests。 */
function requestBilling(amount: number): GatewayBillingInfo {
  return { usage: [{ unit: "requests", amount }] };
}

/** 失败、空结果、超时与 Harness 服务端搜索均不按 Search API 请求计费，显式反馈 0。 */
function fail(
  kind: GatewaySearchError["kind"],
  message: string,
  started: number,
  fields: FailureFields = {},
): GatewaySearchResult {
  return {
    ok: false,
    error: { kind, message, ...fields },
    latencyMs: Date.now() - started,
    billing: requestBilling(0),
  };
}

/** 上游把错误塞在 200 响应里（Anthropic 风格）。 */
function isErrorBody(data: unknown): boolean {
  return !!data && typeof data === "object" && (data as JsonObject).type === "error";
}

function stringMessage(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  return value.length > 0 ? value : undefined;
}

function errorFieldMessage(err: unknown): string | undefined {
  const direct = stringMessage(err);
  if (direct) return direct;
  if (!err || typeof err !== "object") return undefined;
  return stringMessage((err as JsonObject).message);
}

function extractErrorDetail(data: unknown): string | undefined {
  if (!data || typeof data !== "object") return undefined;
  const obj = data as JsonObject;
  const fromError = errorFieldMessage(obj.error);
  if (fromError) return fromError;
  return stringMessage(obj.message);
}

function errorBodyMessage(data: unknown): string {
  const detail = extractErrorDetail(data);
  return detail ? `DeepSeek 返回错误：${detail}` : "DeepSeek 返回错误响应";
}

function parseErrorMessage(text: string): string {
  try {
    const data: unknown = JSON.parse(text);
    const detail = extractErrorDetail(data);
    if (detail) return detail;
  } catch {
    /* 非 JSON：退回原文 */
  }
  return text.length > 200 ? `${text.slice(0, 200)}…` : text;
}

/** 尽量从错误响应 body 里取 `error.message`（兼容纯文本）。 */
async function readErrorMessage(res: Response, isTimedOut: () => boolean): Promise<string | undefined> {
  try {
    const text = await res.text();
    if (!text) return undefined;
    return parseErrorMessage(text);
  } catch (err) {
    if (isTimedOut() || isAbortLikeError(err)) throw err;
    return undefined;
  }
}

async function cancelBody(res: Response): Promise<void> {
  await res.body?.cancel().catch(() => {});
}

function specialHttpFailure(
  status: number,
  retryField: { retryAfterMs?: number },
): { kind: GatewaySearchError["kind"]; message: string; fields: FailureFields } | undefined {
  if (status === 401 || status === 403) {
    return {
      kind: "auth",
      message: `DeepSeek 鉴权失败（HTTP ${status}）`,
      fields: {
        status,
        category: status === 403 ? "permission_denied" : "authentication",
        retryable: false,
        ...retryField,
      },
    };
  }
  if (status === 402) {
    // 官方错误文档：HTTP 402 明确表示账户余额不足，不可自动重试。
    return {
      kind: "api",
      message: "DeepSeek 余额不足（HTTP 402）",
      fields: { status: 402, category: "quota_exhausted", retryable: false, quotaExhausted: true, ...retryField },
    };
  }
  if (status === 429) {
    // 官方错误文档：HTTP 429 为 QPS 限流，等待后重试；透传 Retry-After。
    return {
      kind: "api",
      message: "DeepSeek 请求限流（HTTP 429）",
      fields: { status: 429, category: "rate_limited", retryable: true, ...retryField },
    };
  }
  return undefined;
}

async function httpFailure(
  res: Response,
  started: number,
  isTimedOut: () => boolean,
): Promise<GatewaySearchResult> {
  const retryAfterMs = parseRetryAfter(res.headers);
  const retryField = retryAfterMs === undefined ? {} : { retryAfterMs };
  const special = specialHttpFailure(res.status, retryField);
  if (special) {
    await cancelBody(res);
    return fail(special.kind, special.message, started, special.fields);
  }
  const detail = await readErrorMessage(res, isTimedOut);
  const suffix = detail ? `：${detail}` : "";
  return fail("api", `DeepSeek HTTP ${res.status}${suffix}`, started, {
    status: res.status,
    ...retryField,
  });
}

function thrownFailure(
  err: unknown,
  timeoutMs: number,
  started: number,
  timedOut = false,
): GatewaySearchResult {
  if (timedOut || isAbortLikeError(err)) {
    return fail("timeout", `DeepSeek 请求超时（>${timeoutMs}ms）`, started);
  }
  return fail("network", err instanceof Error ? err.message : String(err), started);
}

interface MappedRawItem {
  hit: WebHit;
  /**
   * 仅用于该源内部的候选排序；上游未给 rerank_score 时取中性次序分 0.5。
   * 这不是来源原始分，不写入候选 score；min_score 也不据它过滤缺失分项。
   */
  sortScore: number;
}

function firstNonEmpty(...values: Array<string | undefined>): string {
  for (const value of values) {
    if (value !== undefined) return value;
  }
  return "";
}

function pickContent(item: RawItem, needContent: boolean): string {
  const content = optionalString(item.content);
  const summary = optionalString(item.summary);
  const snippet = optionalString(item.snippet);
  return needContent
    ? firstNonEmpty(content, summary, snippet)
    : firstNonEmpty(summary, snippet, content);
}

function rawItemScore(item: RawItem): number | undefined {
  const raw = item.rerank_score;
  if (typeof raw !== "number") return undefined;
  if (!Number.isFinite(raw)) return undefined;
  return clamp(raw / 3, 0, 1);
}

function mapRawItem(item: RawItem, needContent: boolean): MappedRawItem | undefined {
  const url = optionalString(item.url);
  if (!url) return undefined;

  const siteName = optionalString(item.site_name);
  const title = firstNonEmpty(optionalString(item.title), siteName, hostnameOf(url));
  // 默认用 summary（面向模型的定向摘要）；显式 need_content 时优先正文。
  const content = pickContent(item, needContent);
  const score = rawItemScore(item);

  const hit: WebHit = { url, title, content, engine: "deepseek" };
  if (score !== undefined) hit.score = score;
  if (typeof item.date === "string") hit.publishedDate = item.date;
  return { hit, sortScore: score ?? 0.5 };
}

function textCitations(block: unknown): unknown[] | undefined {
  if (!block || typeof block !== "object") return undefined;
  const obj = block as JsonObject;
  if (obj.type !== "text") return undefined;
  return Array.isArray(obj.citations) ? obj.citations : undefined;
}

function setCitationIfAbsent(map: Map<string, string>, key: string, text: string): void {
  if (!map.has(key)) map.set(key, text);
}

function addCitation(map: Map<string, string>, citation: unknown): void {
  if (!citation || typeof citation !== "object") return;
  const item = citation as JsonObject;
  const url = optionalString(item.url);
  const text = optionalString(item.cited_text);
  if (!url || !text) return;
  setCitationIfAbsent(map, url, text);
  setCitationIfAbsent(map, normalizeUrlKey(url), text);
}

/** 从所有 text 块的 citations 建 `url -> cited_text`，首次出现优先。 */
function collectCitations(content: readonly unknown[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const block of content) {
    const citations = textCitations(block);
    if (!citations) continue;
    for (const citation of citations) {
      addCitation(map, citation);
    }
  }
  return map;
}

function mapHarnessResult(
  item: JsonObject,
  citedText: Map<string, string>,
): WebHit | undefined {
  const url = optionalString(item.url);
  if (!url) return undefined;

  const siteName = optionalString(item.site_name);
  const title = firstNonEmpty(optionalString(item.title), siteName, hostnameOf(url));
  const content = firstNonEmpty(
    optionalString(item.snippet),
    citedText.get(url),
    citedText.get(normalizeUrlKey(url)),
  );
  const hit: WebHit = {
    url,
    title,
    content,
    engine: "deepseek_harness",
  };
  if (typeof item.page_age === "string") hit.publishedDate = item.page_age;
  return hit;
}

type ParsedDeepSeek<T> = { ok: true; data: T } | { ok: false; result: GatewaySearchResult };

async function parseDeepSeekJson<T>(res: Response, started: number): Promise<ParsedDeepSeek<T>> {
  const text = await res.text();
  let data: T;
  try {
    data = JSON.parse(text) as T;
  } catch {
    return { ok: false, result: fail("invalid", "DeepSeek 返回非 JSON", started) };
  }
  if (isErrorBody(data)) return { ok: false, result: fail("api", errorBodyMessage(data), started) };
  return { ok: true, data };
}

function buildRawPayload(
  query: string,
  options: DeepSeekRawOptions,
  limit: number,
): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    query: truncateChars(query, 128),
    count: limit,
    need_content: options.needContent,
  };
  if (options.localization.length > 0) payload.localization = options.localization;
  return payload;
}

function mapRawItems(items: unknown, needContent: boolean): MappedRawItem[] {
  const list = Array.isArray(items) ? items : [];
  const mapped: MappedRawItem[] = [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const result = mapRawItem(item as RawItem, needContent);
    if (result) mapped.push(result);
  }
  return mapped;
}

function filterRawResults(
  mapped: MappedRawItem[],
  minScore: number | undefined,
): MappedRawItem[] {
  if (minScore === undefined) return mapped;
  const threshold = minScore;
  return mapped.filter((result) => result.hit.score === undefined || result.hit.score >= threshold);
}

function buildHarnessPayload(
  query: string,
  options: DeepSeekHarnessOptions,
): Record<string, unknown> {
  return {
    model: options.model,
    max_tokens: options.maxTokens,
    messages: [{ role: "user", content: `Perform a web search for the query: ${query}` }],
    tools: [{ type: "deepseek_web_search", name: "deepseek_web_search" }],
    thinking: { type: "disabled" },
  };
}

async function readHarnessResponse(
  res: Response,
  started: number,
): Promise<ParsedDeepSeek<HarnessResponse>> {
  const parsed = await parseDeepSeekJson<HarnessResponse>(res, started);
  if (!parsed.ok) return parsed;
  if (parsed.data.stop_reason === "refusal") {
    return {
      ok: false,
      result: fail("api", "DeepSeek 拒绝执行搜索（stop_reason: refusal）", started),
    };
  }
  return parsed;
}

interface HarnessCollectState {
  seen: Set<string>;
  hits: WebHit[];
  sawSearchResultBlock: boolean;
  searchErrorMessage: string | undefined;
}

function harnessBlocks(data: HarnessResponse): unknown[] {
  return Array.isArray(data.content) ? data.content : [];
}

function setSearchErrorMessage(state: HarnessCollectState, errorCode: unknown): void {
  state.searchErrorMessage = optionalString(errorCode) ?? "搜索失败";
}

function recordBlockError(content: unknown, state: HarnessCollectState): void {
  if (!content || typeof content !== "object") return;
  const error = content as JsonObject;
  if (error.type !== "web_search_tool_result_error") return;
  setSearchErrorMessage(state, error.error_code);
}

function addHarnessHit(
  item: JsonObject,
  state: HarnessCollectState,
  citedText: Map<string, string>,
): void {
  const url = optionalString(item.url);
  if (!url) return;
  const key = normalizeUrlKey(url);
  if (state.seen.has(key)) return;
  state.seen.add(key);
  const result = mapHarnessResult(item, citedText);
  if (result) state.hits.push(result);
}

function processResultItem(
  rawItem: unknown,
  state: HarnessCollectState,
  citedText: Map<string, string>,
): void {
  if (!rawItem || typeof rawItem !== "object") return;
  const item = rawItem as JsonObject;
  if (item.type === "web_search_tool_result_error") {
    setSearchErrorMessage(state, item.error_code);
    return;
  }
  if (item.type !== "web_search_result") return;
  addHarnessHit(item, state, citedText);
}

function processSearchBlock(
  blockObj: JsonObject,
  state: HarnessCollectState,
  citedText: Map<string, string>,
): void {
  state.sawSearchResultBlock = true;
  const content = blockObj.content;
  if (!Array.isArray(content)) {
    recordBlockError(content, state);
    return;
  }
  for (const rawItem of content) {
    processResultItem(rawItem, state, citedText);
  }
}

function collectHarnessHits(
  blocks: readonly unknown[],
  citedText: Map<string, string>,
): HarnessCollectState {
  const state: HarnessCollectState = {
    seen: new Set<string>(),
    hits: [],
    sawSearchResultBlock: false,
    searchErrorMessage: undefined,
  };
  for (const block of blocks) {
    if (!block || typeof block !== "object") continue;
    const blockObj = block as JsonObject;
    if (blockObj.type !== "web_search_tool_result") continue;
    processSearchBlock(blockObj, state, citedText);
  }
  return state;
}

function harnessFailureResult(
  state: HarnessCollectState,
  started: number,
): GatewaySearchResult | undefined {
  if (state.hits.length === 0 && state.searchErrorMessage) {
    return fail("api", `DeepSeek 搜索失败：${state.searchErrorMessage}`, started);
  }
  if (!state.sawSearchResultBlock) {
    return fail("api", "DeepSeek 未触发服务端搜索（没有 web_search_tool_result）", started);
  }
  return undefined;
}

/** 调用 DeepSeek Search API（raw 模式）。 */
export async function searchDeepSeekRaw(
  query: string,
  options: DeepSeekRawOptions,
): Promise<GatewaySearchResult> {
  const started = Date.now();
  const limit = resolveDeepSeekLimit(options.limit);
  const payload = buildRawPayload(query, options, limit);

  const timeout = createDeadline(options.signal, options.timeoutMs);
  try {
    const res = await fetch(joinUrl(options.baseUrl, "/search"), {
      method: "POST",
      headers: {
        Authorization: `Bearer ${options.apiKey}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify(payload),
      redirect: "error",
      signal: timeout.signal,
    });

    if (!res.ok) return await httpFailure(res, started, timeout.timedOut);

    const parsed = await parseDeepSeekJson<RawResponse>(res, started);
    if (!parsed.ok) return parsed.result;

    const rawResults = parsed.data.results;
    // 官方计费规则：仅 HTTP 200 且返回非空 results 数组的成功请求计费。
    const billable = Array.isArray(rawResults) && rawResults.length > 0;
    const mapped = mapRawItems(rawResults, options.needContent);
    // 稳定降序：Array.prototype.sort 在现代运行时保证稳定。
    mapped.sort((a, b) => b.sortScore - a.sortScore);
    const filtered = filterRawResults(mapped, options.minScore);

    const page = webSearchResult(
      filtered.slice(0, limit).map((result) => result.hit),
      Date.now() - started,
    );
    return { ...page, billing: requestBilling(billable ? 1 : 0) };
  } catch (err) {
    return thrownFailure(err, options.timeoutMs, started, timeout.timedOut());
  } finally {
    timeout.dispose();
  }
}

/** 调用 DeepSeek Harness Messages + `deepseek_web_search`（harness 模式）。 */
export async function searchDeepSeekHarness(
  query: string,
  options: DeepSeekHarnessOptions,
): Promise<GatewaySearchResult> {
  const started = Date.now();
  const limit = resolveDeepSeekLimit(options.limit);
  const payload = buildHarnessPayload(query, options);

  const timeout = createDeadline(options.signal, options.timeoutMs);
  try {
    const res = await fetch(joinUrl(options.baseUrl, "/messages"), {
      method: "POST",
      headers: {
        "x-api-key": options.apiKey,
        authorization: `Bearer ${options.apiKey}`,
        "anthropic-version": options.apiVersion,
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify(payload),
      redirect: "error",
      signal: timeout.signal,
    });

    if (!res.ok) return await httpFailure(res, started, timeout.timedOut);

    const parsed = await readHarnessResponse(res, started);
    if (!parsed.ok) return parsed.result;

    const blocks = harnessBlocks(parsed.data);
    const citedText = collectCitations(blocks);
    const state = collectHarnessHits(blocks, citedText);
    const failure = harnessFailureResult(state, started);
    if (failure) return failure;

    const page = webSearchResult(state.hits.slice(0, limit), Date.now() - started);
    // 官方规则：Harness 服务端 web 搜索不按 Search API 请求计费，仅计模型 token，不扣请求预算。
    return { ...page, billing: requestBilling(0) };
  } catch (err) {
    return thrownFailure(err, options.timeoutMs, started, timeout.timedOut());
  } finally {
    timeout.dispose();
  }
}
