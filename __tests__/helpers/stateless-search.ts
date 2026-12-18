/**
 * 无状态搜索测试夹具：目标配置只使用 search.sources.web（SearXNG），
 * 上游按查询脚本化返回原始响应，不保存限流/额度/健康等业务状态。
 */
import { expect, vi } from "vitest";
import type { DomainFilter } from "../../src/filter/domain-filter.js";
import { Logger } from "../../src/logger.js";
import {
  createRuntimeSearchService,
  type RuntimeSearchServiceOptions,
} from "../../src/search/runtime-service.js";
import type { SearchMetrics, SearchService } from "../../src/search/service.js";
import { defaultSecrets, type Settings } from "../../src/settings/index.js";
import { settingsSchema } from "../../src/settings/schema.js";
import {
  hangUntilAbort,
  makeFetchStub,
  responseWithStream,
} from "./network.js";

export const TARGET_SOURCE_URL = "http://searx.web.test";
export const TARGET_SOURCE_ID = "web";
export const TARGET_NAMED_SOURCE_ID = "web:google";
export const TARGET_SOURCE_TIMEOUT_MS = 5000;
export const TARGET_REQUEST_TIMEOUT_MS = 1000;
export const TARGET_MAX_CONCURRENT = 2;

export type FaultKind =
  | "ok"
  | "empty"
  | "http_429"
  | "http_401"
  | "http_500"
  | "connect_refused"
  | "headers_hang"
  | "body_hang"
  | "body_chunks"
  | "body_truncated"
  | "body_corrupt"
  | "body_oversize"
  | "stream_break"
  | "late_return"
  | "gated_ok";

export interface FaultScript {
  kind: FaultKind;
  retryAfterSeconds?: number;
  headersDelayMs?: number;
  bodyDelayMs?: number;
  lateDelayMs?: number;
  oversizeBytes?: number;
  ignoreAbort?: boolean;
}

export interface UpstreamCall {
  id: number;
  query: string;
  engines: string | null;
  url: string;
  startedAt: number;
  aborted: boolean;
  script: FaultScript;
  headersAt?: number;
}

interface PendingGate {
  release: () => void;
}

export interface StatelessUpstream {
  setDefaultScript(script: FaultScript): void;
  setScript(query: string, script: FaultScript): void;
  clearCalls(): void;
  callsFor(query: string): UpstreamCall[];
  releaseNext(): boolean;
  pendingGateCount(): number;
  fetch: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  calls: UpstreamCall[];
  inflight: number;
}

export interface TargetWorld {
  upstream: StatelessUpstream;
  svc: SearchService;
  metrics: SearchMetrics[];
  settings: Settings;
  recreateService(): SearchService;
}

const silentLogger = new Logger("error");
silentLogger.error = () => {};

const disabledDomainFilter: DomainFilter = {
  enabled: false,
  blocked: new Set(),
  allowlist: new Set(),
  count: 0,
};

const JSON_HEADERS = { "Content-Type": "application/json" };
const CONFIG_BODY = JSON.stringify({
  engines: [
    { name: "google", enabled: true },
    { name: "mock", enabled: true },
  ],
  categories: ["general", "news"],
});

export function targetSourceConfig(): Record<string, unknown> {
  return {
    web: {
      type: "searxng",
      url: TARGET_SOURCE_URL,
      timeout_ms: TARGET_SOURCE_TIMEOUT_MS,
    },
  };
}

export interface TargetSettingsOptions {
  requestTimeoutMs?: number;
  maxConcurrent?: number;
  sourceMaxConcurrent?: number;
  routing?: unknown;
  sourceConfig?: Record<string, unknown>;
  fetchMaxBytes?: number;
}

function searchSettingsRaw(options: TargetSettingsOptions): Record<string, unknown> {
  const raw: Record<string, unknown> = {
    max_concurrent: options.maxConcurrent ?? TARGET_MAX_CONCURRENT,
    source_max_concurrent: options.sourceMaxConcurrent ?? TARGET_MAX_CONCURRENT,
    request_timeout_ms: options.requestTimeoutMs ?? TARGET_REQUEST_TIMEOUT_MS,
    sources: options.sourceConfig ?? targetSourceConfig(),
  };
  if (options.routing !== undefined) raw.routing = options.routing;
  return raw;
}

export function targetSettingsRaw(options: TargetSettingsOptions = {}): Record<string, unknown> {
  const raw: Record<string, unknown> = {
    ad_filter: { enabled: false },
    rerank: { enabled: false },
    search: searchSettingsRaw(options),
  };
  if (options.fetchMaxBytes !== undefined) raw.fetch = { max_bytes: options.fetchMaxBytes };
  return raw;
}

export function parseTargetSettings(options: TargetSettingsOptions = {}): Settings {
  return settingsSchema.parse(targetSettingsRaw(options));
}

function searxngOkBody(query: string): string {
  return JSON.stringify({
    results: [
      {
        url: `https://web.example/${query}`,
        title: `WebHit:${query}`,
        content: "web content",
        engine: "google",
        score: 0.9,
      },
    ],
  });
}

function hugeBody(query: string, bytes = 6 * 1024 * 1024): string {
  return JSON.stringify({
    results: [{ url: `https://web.example/${query}`, title: `WebHit:${query}`, content: "x".repeat(bytes) }],
  });
}

const TEXT_BODY_BUILDERS: Record<FaultKind, (query: string) => string> = {
  ok: searxngOkBody,
  empty: () => JSON.stringify({ results: [] }),
  http_429: () => JSON.stringify({ error: "rate limited" }),
  http_401: () => JSON.stringify({ error: "unauthorized" }),
  http_500: () => JSON.stringify({ error: "upstream failed" }),
  connect_refused: () => "",
  headers_hang: () => "",
  body_hang: () => '{"results":[',
  body_chunks: searxngOkBody,
  body_truncated: () => '{"results":[{"url":',
  body_corrupt: () => "<not-json>",
  body_oversize: hugeBody,
  stream_break: () => '{"results":[',
  late_return: searxngOkBody,
  gated_ok: searxngOkBody,
};

const STATUS_BY_KIND: Partial<Record<FaultKind, number>> = {
  http_429: 429,
  http_401: 401,
  http_500: 500,
};

const STREAM_FAILURE_BODY = "stream broken";

function errorHeaders(status: number, script: FaultScript): Record<string, string> {
  if (status !== 429) return JSON_HEADERS;
  return {
    ...JSON_HEADERS,
    "Retry-After": String(script.retryAfterSeconds ?? 30),
  };
}

function chunkedBody(query: string, script: FaultScript): Response {
  const body = TEXT_BODY_BUILDERS.body_chunks(query);
  const first = Math.floor(body.length / 3);
  const second = Math.floor((body.length * 2) / 3);
  const delay = script.bodyDelayMs ?? 0;
  return responseWithStream(null, {
    headers: JSON_HEADERS,
    chunks: [
      { text: body.slice(0, first) },
      { text: body.slice(first, second), delayMs: delay },
      { text: body.slice(second), delayMs: delay },
    ],
  });
}

function gatedBodyResponse(query: string, gate: PendingGate, signal: AbortSignal | null, ignoreAbort: boolean): Response {
  const encoder = new TextEncoder();
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
      gate.release = () => {
        try {
          controller.enqueue(encoder.encode(searxngOkBody(query)));
          controller.close();
        } catch {
          /* 已取消 */
        }
      };
      if (ignoreAbort) return;
      signal?.addEventListener("abort", () => {
        try {
          controller.error(new Error("aborted"));
        } catch {
          /* 已关闭 */
        }
      }, { once: true });
    },
  });
  return new Response(stream, { status: 200, headers: JSON_HEADERS });
}

function lateResponse(query: string, script: FaultScript): Promise<Response> {
  const delay = script.lateDelayMs ?? 1200;
  return new Promise((resolve) => {
    setTimeout(() => {
      resolve(new Response(searxngOkBody(query), { status: 200, headers: JSON_HEADERS }));
    }, delay);
  });
}

function waitHeaders(delayMs: number, produce: () => Response | Promise<Response>, signal: AbortSignal | null): Promise<Response> {
  if (delayMs <= 0) return Promise.resolve().then(produce);
  return new Promise<Response>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("aborted"));
      return;
    }
    let settled = false;
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error("aborted"));
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      Promise.resolve().then(produce).then(resolve, reject);
    }, delayMs);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function standardResponse(kind: FaultKind, query: string, script: FaultScript): Response {
  const status = STATUS_BY_KIND[kind] ?? 200;
  const body = TEXT_BODY_BUILDERS[kind](query);
  return new Response(body, { status, headers: errorHeaders(status, script) });
}

function delayedStandardResponse(kind: FaultKind, query: string, script: FaultScript, signal: AbortSignal | null): Response {
  const delay = script.bodyDelayMs ?? 0;
  if (delay <= 0) return standardResponse(kind, query, script);
  return responseWithStream(signal, {
    status: STATUS_BY_KIND[kind] ?? 200,
    headers: errorHeaders(STATUS_BY_KIND[kind] ?? 200, script),
    chunks: [{ text: TEXT_BODY_BUILDERS[kind](query), delayMs: delay }],
  });
}

function hangResponse(kind: FaultKind, query: string, signal: AbortSignal | null): Response | Promise<Response> {
  if (kind === "headers_hang") return hangUntilAbort(signal);
  const partial = TEXT_BODY_BUILDERS.body_hang(query);
  return responseWithStream(signal, {
    headers: JSON_HEADERS,
    chunks: [{ text: partial }],
    hang: true,
  });
}

function failingStreamResponse(query: string, script: FaultScript, signal: AbortSignal | null): Response {
  const first = TEXT_BODY_BUILDERS.stream_break(query);
  return responseWithStream(signal, {
    headers: JSON_HEADERS,
    chunks: [{ text: first }],
    error: { delayMs: script.bodyDelayMs ?? 1, error: new TypeError(STREAM_FAILURE_BODY) },
  });
}

function delayedOversizeResponse(script: FaultScript, query: string, signal: AbortSignal | null): Response {
  const body = hugeBody(query, script.oversizeBytes);
  if (!script.bodyDelayMs) return new Response(body, { status: 200, headers: JSON_HEADERS });
  return responseWithStream(signal, {
    headers: JSON_HEADERS,
    chunks: [{ text: body, delayMs: script.bodyDelayMs }],
  });
}

type SpecialHandler = (
  script: FaultScript,
  query: string,
  signal: AbortSignal | null,
  gates: PendingGate[],
) => Response | Promise<Response>;

function gatedHandler(
  script: FaultScript,
  query: string,
  signal: AbortSignal | null,
  gates: PendingGate[],
): Promise<Response> {
  return waitHeaders(script.headersDelayMs ?? 0, () => {
    const gate: PendingGate = { release: () => {} };
    gates.push(gate);
    if (!script.ignoreAbort) {
      signal?.addEventListener("abort", () => removeGate(gates, gate), { once: true });
    }
    return gatedBodyResponse(query, gate, signal, script.ignoreAbort === true);
  }, signal);
}

const SPECIAL_HANDLERS: Partial<Record<FaultKind, SpecialHandler>> = {
  connect_refused: () => Promise.reject(new Error("connect ECONNREFUSED 127.0.0.1:9")),
  late_return: (script, query) => lateResponse(query, script),
  body_oversize: (script, query, signal) =>
    waitHeaders(script.headersDelayMs ?? 0, () => delayedOversizeResponse(script, query, signal), signal),
  headers_hang: (script, query, signal) =>
    waitHeaders(script.headersDelayMs ?? 0, () => hangResponse("headers_hang", query, signal), signal),
  body_hang: (script, query, signal) =>
    waitHeaders(script.headersDelayMs ?? 0, () => hangResponse("body_hang", query, signal), signal),
  body_chunks: (script, query, signal) =>
    waitHeaders(script.headersDelayMs ?? 0, () => chunkedBody(query, script), signal),
  stream_break: (script, query, signal) =>
    waitHeaders(script.headersDelayMs ?? 0, () => failingStreamResponse(query, script, signal), signal),
  gated_ok: gatedHandler,
};

function createScriptedResponse(
  script: FaultScript,
  query: string,
  signal: AbortSignal | null,
  gates: PendingGate[],
): Response | Promise<Response> {
  const special = SPECIAL_HANDLERS[script.kind];
  if (special) return special(script, query, signal, gates);
  return waitHeaders(
    script.headersDelayMs ?? 0,
    () => delayedStandardResponse(script.kind, query, script, signal),
    signal,
  );
}

function parseCallQuery(url: string): { query: string; engines: string | null } {
  const parsed = new URL(url);
  return {
    query: parsed.searchParams.get("q") ?? "",
    engines: parsed.searchParams.get("engines") || null,
  };
}

function removeGate(gates: PendingGate[], gate: PendingGate): void {
  const index = gates.indexOf(gate);
  if (index >= 0) gates.splice(index, 1);
}

export function createStatelessUpstream(): StatelessUpstream {
  let defaultScript: FaultScript = { kind: "ok" };
  const scripts = new Map<string, FaultScript>();
  const gates: PendingGate[] = [];
  const calls: UpstreamCall[] = [];
  const upstream: StatelessUpstream = {
    calls,
    inflight: 0,
    fetch: async () => new Response(null, { status: 500 }),
    setDefaultScript(script: FaultScript) {
      defaultScript = script;
    },
    setScript(query: string, script: FaultScript) {
      scripts.set(query, script);
    },
    clearCalls() {
      calls.length = 0;
    },
    callsFor(query: string) {
      return calls.filter((call) => call.query === query);
    },
    releaseNext() {
      const gate = gates.shift();
      if (!gate) return false;
      gate.release();
      return true;
    },
    pendingGateCount() {
      return gates.length;
    },
  };

  const handler = (url: string, init: RequestInit): Promise<Response> => {
    if (new URL(url).pathname.endsWith("/config")) {
      upstream.inflight += 1;
      return Promise.resolve(
        new Response(CONFIG_BODY, { status: 200, headers: JSON_HEADERS }),
      ).finally(() => {
        upstream.inflight -= 1;
      });
    }
    const { query, engines } = parseCallQuery(url);
    const script = scripts.get(query) ?? defaultScript;
    const signal = init.signal ?? null;
    const call: UpstreamCall = {
      id: calls.length + 1,
      query,
      engines,
      url,
      startedAt: Date.now(),
      aborted: false,
      script,
    };
    calls.push(call);
    upstream.inflight += 1;
    signal?.addEventListener("abort", () => {
      call.aborted = true;
    }, { once: true });
    return Promise.resolve(createScriptedResponse(script, query, signal, gates)).then(
      (response) => {
        call.headersAt = Date.now();
        return response;
      },
    ).finally(() => {
      upstream.inflight -= 1;
    });
  };
  const stub = makeFetchStub(handler);
  upstream.fetch = stub.fetch;
  return upstream;
}

export interface CreateTargetWorldOptions extends TargetSettingsOptions {
  upstream?: StatelessUpstream;
}

export function createTargetWorld(options: CreateTargetWorldOptions = {}): TargetWorld {
  const upstream = options.upstream ?? createStatelessUpstream();
  const stub = makeFetchStub((url, init) => upstream.fetch(url, init));
  vi.stubGlobal("fetch", stub.fetch);
  const settings = parseTargetSettings(options);
  const metrics: SearchMetrics[] = [];
  const serviceOptions: RuntimeSearchServiceOptions = {
    domainFilter: disabledDomainFilter,
    metricsSink: (item) => {
      metrics.push(item);
    },
  };
  const makeService = (): SearchService =>
    createRuntimeSearchService(settings, defaultSecrets(), silentLogger, serviceOptions);
  const world: TargetWorld = {
    upstream,
    svc: makeService(),
    metrics,
    settings,
    recreateService() {
      const service = makeService();
      world.svc = service;
      return service;
    },
  };
  return world;
}

export function calledSourceMetrics(metrics: SearchMetrics) {
  return (metrics.sourceMetrics ?? []).filter((source) => source.called);
}

export function assertNoResidualTimers(): void {
  expect(vi.getTimerCount()).toBe(0);
}
