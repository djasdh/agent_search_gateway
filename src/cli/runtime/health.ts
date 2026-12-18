/** /health 与后端探针：所有探测都带超时，失败折算成结构化结果而非异常。 */

import { gatewayHealthUrl } from "../ports.js";
import { startTimeout } from "../../utils/timeout.js";

export interface ServiceProbe {
  up: boolean;
  latency_ms?: number;
  error?: string;
  version?: string;
  uptime_s?: number;
}

export interface BackendHealth {
  status?: unknown;
  latencyMs?: unknown;
  error?: unknown;
}

export interface GatewayHealthReport {
  gateway?: { version?: unknown; uptimeSec?: unknown; uptime_s?: unknown };
  searxng?: unknown;
  flaresolverr?: unknown;
}

export interface GatewayProbeResult {
  probe: ServiceProbe;
  body: GatewayHealthReport | null;
}

export const DEFAULT_PROBE_TIMEOUT_MS = 2000;

function directErrorCode(record: { code?: unknown; name?: unknown }): string | undefined {
  if (typeof record.code === "string" && record.code) return record.code;
  if (record.name === "TimeoutError" || record.name === "AbortError") return "ETIMEDOUT";
  return undefined;
}

function causeErrorCode(cause: unknown, error: unknown): string | undefined {
  if (cause === undefined || cause === error) return undefined;
  return errorCode(cause);
}

function errorCode(error: unknown): string | undefined {
  if (!error || typeof error !== "object") return undefined;
  const record = error as { code?: unknown; name?: unknown; cause?: unknown };
  return directErrorCode(record) ?? causeErrorCode(record.cause, error);
}

/** 把 fetch 异常压成契约里的 error 字符串（例如 ECONNREFUSED / ETIMEDOUT）。 */
export function describeError(error: unknown): string {
  const code = errorCode(error);
  if (code) return code;
  if (error instanceof Error) return error.message;
  return String(error);
}

async function withTimeoutResponse<T>(
  url: string,
  timeoutMs: number,
  headers: Record<string, string> | undefined,
  consume: (response: Response) => Promise<T>,
): Promise<T> {
  const timeout = startTimeout(Math.max(1, Math.ceil(timeoutMs)));
  try {
    const response = await fetch(url, {
      // 超时同时约束响应头与响应体读取，统一在 finally 清理定时器。
      signal: timeout.signal,
      redirect: "manual",
      // 探测是一次性的：不复用连接，避免 keep-alive socket 拖住 CLI/supervisor 退出。
      headers: { connection: "close", ...(headers ?? {}) },
    });
    return await consume(response);
  } finally {
    timeout.dispose();
  }
}

async function drain(response: Response): Promise<void> {
  try {
    await response.arrayBuffer();
  } catch {
    // 状态码仍可作为判断依据。
  }
}

/** 通用探针：GET 一个 URL，2xx 视为 up（3xx 不跟随）。 */
export async function probeUrl(url: string, timeoutMs = DEFAULT_PROBE_TIMEOUT_MS): Promise<ServiceProbe> {
  const started = Date.now();
  try {
    const result = await withTimeoutResponse(url, timeoutMs, undefined, async (response) => {
      const latency = Date.now() - started;
      await drain(response);
      return { response, latency };
    });
    if (!result.response.ok) {
      return { up: false, latency_ms: result.latency, error: `HTTP ${result.response.status}` };
    }
    return { up: true, latency_ms: result.latency };
  } catch (error) {
    return {
      up: false,
      latency_ms: Date.now() - started,
      error: describeError(error),
    };
  }
}

function parseGatewayBody(text: string): GatewayHealthReport | null {
  try {
    const data = JSON.parse(text) as unknown;
    if (!data || typeof data !== "object" || Array.isArray(data)) return null;
    return data as GatewayHealthReport;
  } catch {
    return null;
  }
}

async function readGatewayResponse(
  port: number,
  timeoutMs: number,
  started: number,
): Promise<{ response: Response; latency: number; text: string }> {
  return withTimeoutResponse(
    gatewayHealthUrl(port),
    timeoutMs,
    { accept: "application/json" },
    async (response) => {
      const latency = Date.now() - started;
      const text = await response.text().catch(() => "");
      return { response, latency, text };
    },
  );
}

function applyGatewayVersion(
  probe: ServiceProbe,
  gateway: GatewayHealthReport["gateway"],
): void {
  if (gateway && typeof gateway.version === "string") probe.version = gateway.version;
}

function readGatewayUptime(gateway: GatewayHealthReport["gateway"]): unknown {
  if (!gateway) return undefined;
  return gateway.uptimeSec ?? gateway.uptime_s;
}

function applyGatewayUptime(
  probe: ServiceProbe,
  gateway: GatewayHealthReport["gateway"],
): void {
  const uptime = readGatewayUptime(gateway);
  if (typeof uptime === "number" && Number.isFinite(uptime)) {
    probe.uptime_s = Math.max(0, Math.floor(uptime));
  }
}

function applyGatewayMetadata(
  probe: ServiceProbe,
  gateway: GatewayHealthReport["gateway"],
): void {
  applyGatewayVersion(probe, gateway);
  applyGatewayUptime(probe, gateway);
}

function upGatewayResult(latency: number, text: string): GatewayProbeResult {
  const body = parseGatewayBody(text);
  const probe: ServiceProbe = { up: true, latency_ms: latency };
  applyGatewayMetadata(probe, body?.gateway);
  return { probe, body };
}

function gatewayErrorResult(started: number, error: unknown): GatewayProbeResult {
  return {
    probe: {
      up: false,
      latency_ms: Date.now() - started,
      error: describeError(error),
    },
    body: null,
  };
}

/** gateway /health：一次取得版本、运行时长和两个后端状态。 */
export async function probeGateway(
  port: number,
  timeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
): Promise<GatewayProbeResult> {
  const started = Date.now();
  try {
    const { response, latency, text } = await readGatewayResponse(port, timeoutMs, started);
    if (!response.ok) {
      return {
        probe: { up: false, latency_ms: latency, error: `HTTP ${response.status}` },
        body: null,
      };
    }
    return upGatewayResult(latency, text);
  } catch (error) {
    return gatewayErrorResult(started, error);
  }
}

function classifyBackendStatus(status: unknown): "up" | "down" | null {
  if (status === "up" || status === "ok" || status === true) return "up";
  if (status === "down" || status === "error" || status === false) return "down";
  return null;
}

function applyBackendLatency(probe: ServiceProbe, latencyMs: unknown): void {
  if (typeof latencyMs === "number" && Number.isFinite(latencyMs)) {
    probe.latency_ms = Math.max(0, Math.round(latencyMs));
  }
}

function backendError(error: unknown): string {
  return typeof error === "string" && error ? error : "down";
}

/** 把 gateway /health 里的后端条目映射为探针；结构不符时返回 null 让调用方回退直探。 */
export function probeFromHealth(value: unknown): ServiceProbe | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const entry = value as BackendHealth;
  const state = classifyBackendStatus(entry.status);
  if (!state) return null;

  const probe: ServiceProbe = { up: state === "up" };
  applyBackendLatency(probe, entry.latencyMs);
  if (!probe.up) {
    probe.error = backendError(entry.error);
  }
  return probe;
}
