import { Semaphore } from "../utils/semaphore.js";
import {
  abortError,
  isAbortLikeError,
  raceWithAbort,
  startDeadline,
  type DeadlineHandle,
} from "../utils/timeout.js";
import { assertPublicHttpUrl } from "./ssrf.js";
import { cancelBody, cancelReader } from "./streams.js";
import type { FlaresolverrSettings, SsrfSettings } from "../settings/index.js";

export interface FlareSolverrResult {
  ok: boolean;
  renderedHtml?: string;
  finalUrl?: string;
  statusCode?: number;
  errorKind?: "timeout" | "http" | "network" | "not_ok" | "empty" | "invalid_json" | "too_large" | "blocked";
  errorMessage?: string;
}

interface Solution {
  url?: string;
  status?: number;
  response?: string;
  cookies?: unknown[];
  userAgent?: string;
}

interface V1Response {
  status?: string;
  message?: string;
  solution?: Solution;
}

const MAX_BODY_BYTES = 20 * 1024 * 1024; // 渲染 HTML 上限 20MB

/** FlareSolverr 客户端所需设置切片。 */
export interface FlareSolverrSettingsDeps {
  flaresolverr: FlaresolverrSettings;
  ssrf: SsrfSettings;
}

function canceledResult(): FlareSolverrResult {
  return { ok: false, errorKind: "timeout", errorMessage: "FlareSolverr 请求已取消" };
}

function timedOutResult(timeoutMs: number): FlareSolverrResult {
  return { ok: false, errorKind: "timeout", errorMessage: `FlareSolverr 超时 (>${timeoutMs}ms)` };
}

async function readBodyLimited(
  reader: ReadableStreamDefaultReader<Uint8Array>,
): Promise<{ chunks: Uint8Array[]; tooLarge: boolean }> {
  const chunks: Uint8Array[] = [];
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    received += value.byteLength;
    if (received > MAX_BODY_BYTES) return { chunks, tooLarge: true };
    chunks.push(value);
  }
  return { chunks, tooLarge: false };
}

/**
 * 调用 FlareSolverr /v1 request.get，获取浏览器渲染后的 HTML。
 * 关键：returnOnlyCookies=false → solution.response 返回渲染后 DOM。
 *
 * 并发闸门必须由调用方注入**进程级共享**实例：FlareSolverr 自身无并发上限、
 * 无排队，且无 session 时每个请求都会新建浏览器。若每个 MCP 会话各建一个
 * 信号量，聚合并发会变成 N × max_concurrent，Chromium 内存线性放大。
 */
export function createFlareSolverrClient(
  deps: FlareSolverrSettingsDeps,
  sem: Semaphore = new Semaphore(deps.flaresolverr.max_concurrent),
) {
  const timeoutMs = deps.flaresolverr.timeout_ms;

  type StageResult<T> =
    | { ok: true; value: T }
    | { ok: false; result: FlareSolverrResult };

  const success = <T>(value: T): StageResult<T> => ({ ok: true, value });
  const failure = <T>(result: FlareSolverrResult): StageResult<T> => ({ ok: false, result });
  const abortedResult = (deadline: DeadlineHandle): FlareSolverrResult =>
    deadline.canceled() ? canceledResult() : timedOutResult(timeoutMs);

  function signalAbortedResult(parentDeadline?: DeadlineHandle): FlareSolverrResult {
    return parentDeadline?.timedOut() ? timedOutResult(timeoutMs) : canceledResult();
  }

  function selectStageDeadline(
    externalSignal?: AbortSignal,
    parentDeadline?: DeadlineHandle,
  ): { deadline: DeadlineHandle; owned: boolean } {
    if (parentDeadline && parentDeadline.remainingMs() <= timeoutMs) {
      return { deadline: parentDeadline, owned: false };
    }
    return { deadline: startDeadline(timeoutMs, externalSignal), owned: true };
  }

  function outboundTimeoutMs(deadline: DeadlineHandle): number {
    return Math.max(0, Math.floor(Math.min(timeoutMs, deadline.remainingMs())));
  }

  function blockedResult(reason: string | undefined, url: string): FlareSolverrResult {
    return {
      ok: false,
      errorKind: "blocked",
      errorMessage:
        reason === "private_ip" ? `SSRF 防护：拒绝内网地址 ${url}` : `非法 URL: ${url}`,
    };
  }

  async function checkTarget(
    url: string,
    deadline: DeadlineHandle,
  ): Promise<FlareSolverrResult | null> {
    if (deadline.expired()) return abortedResult(deadline);
    // FlareSolverr 会自行解析并访问 URL，网关必须前置校验协议 + 内网（SSRF）；
    // 慢 DNS 也受本阶段与外部总期限共同约束。
    const check = await raceWithAbort(
      assertPublicHttpUrl(url, {
        exemptCidrs: deps.ssrf.private_ip_exempt_cidrs,
        enabled: deps.ssrf.block_private_ips,
      }),
      deadline.signal,
      deadline.timedOut,
    );
    if (deadline.expired()) return abortedResult(deadline);
    return check.ok ? null : blockedResult(check.reason, url);
  }

  async function sendRequest(
    url: string,
    deadline: DeadlineHandle,
  ): Promise<StageResult<Response>> {
    if (deadline.expired()) return failure(abortedResult(deadline));
    const maxTimeout = outboundTimeoutMs(deadline);
    if (maxTimeout <= 0) return failure(abortedResult(deadline));
    const { signal } = deadline;
    const request = Promise.resolve(fetch(`${deps.flaresolverr.url}/v1`, {
      method: "POST",
      signal,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        cmd: "request.get",
        url,
        maxTimeout,
        returnOnlyCookies: false,
      }),
    }));
    const pending = request.then((res) => {
      if (deadline.expired()) {
        cancelBody(res.body);
        throw abortError();
      }
      return res;
    });
    const res = await raceWithAbort(pending, signal, deadline.timedOut);
    if (deadline.expired()) {
      cancelBody(res.body);
      return failure(abortedResult(deadline));
    }
    if (!res.ok) {
      cancelBody(res.body);
      return failure({ ok: false, errorKind: "http", errorMessage: `FlareSolverr HTTP ${res.status}` });
    }
    return success(res);
  }

  async function readResponseBody(
    res: Response,
    deadline: DeadlineHandle,
  ): Promise<StageResult<Uint8Array[]>> {
    // 限制读取 body；响应体挂起同样受期限约束
    const reader = res.body?.getReader();
    if (!reader) {
      return failure({ ok: false, errorKind: "network", errorMessage: "FlareSolverr 无响应体" });
    }
    let bodyResult: { chunks: Uint8Array[]; tooLarge: boolean };
    try {
      bodyResult = await raceWithAbort(readBodyLimited(reader), deadline.signal, deadline.timedOut);
    } finally {
      cancelReader(reader);
    }
    if (deadline.expired()) return failure(abortedResult(deadline));
    if (bodyResult.tooLarge) {
      return failure({ ok: false, errorKind: "too_large", errorMessage: "FlareSolverr 响应过大" });
    }
    return success(bodyResult.chunks);
  }

  function parseResponse(chunks: Uint8Array[]): StageResult<V1Response> {
    let data: V1Response;
    try {
      data = JSON.parse(Buffer.concat(chunks).toString("utf-8")) as V1Response;
    } catch {
      return failure({ ok: false, errorKind: "invalid_json", errorMessage: "FlareSolverr 返回非 JSON" });
    }
    if (data.status !== "ok") {
      return failure({ ok: false, errorKind: "not_ok", errorMessage: data.message ?? "FlareSolverr 处理失败" });
    }
    return success(data);
  }

  function formatResponse(data: V1Response): FlareSolverrResult {
    const html = data.solution?.response;
    if (!html || html.length === 0) {
      return { ok: false, errorKind: "empty", errorMessage: "FlareSolverr 渲染结果为空" };
    }
    return {
      ok: true,
      renderedHtml: html,
      finalUrl: data.solution?.url,
      statusCode: data.solution?.status,
    };
  }

  async function executeRequest(
    url: string,
    deadline: DeadlineHandle,
  ): Promise<FlareSolverrResult> {
    const blocked = await checkTarget(url, deadline);
    if (blocked) return blocked;
    const sent = await sendRequest(url, deadline);
    if (!sent.ok) return sent.result;
    const chunks = await readResponseBody(sent.value, deadline);
    if (!chunks.ok) return chunks.result;
    const parsed = parseResponse(chunks.value);
    if (!parsed.ok) return parsed.result;
    return formatResponse(parsed.value);
  }

  function classifyRequestError(err: unknown, deadline: DeadlineHandle): FlareSolverrResult {
    if (deadline.canceled()) return canceledResult();
    if (deadline.timedOut() || isAbortLikeError(err)) return timedOutResult(timeoutMs);
    const e = err as Error;
    return { ok: false, errorKind: "network", errorMessage: e.message };
  }

  async function doRequest(
    url: string,
    externalSignal?: AbortSignal,
    parentDeadline?: DeadlineHandle,
  ): Promise<FlareSolverrResult> {
    const { deadline, owned } = selectStageDeadline(externalSignal, parentDeadline);
    try {
      return await executeRequest(url, deadline);
    } catch (err) {
      return classifyRequestError(err, deadline);
    } finally {
      if (owned) deadline.dispose();
    }
  }

  async function acquireSlot(externalSignal?: AbortSignal): Promise<(() => void) | null> {
    if (externalSignal?.aborted) return null;
    try {
      return await sem.acquire(externalSignal);
    } catch (err) {
      if (externalSignal?.aborted || isAbortLikeError(err)) return null;
      throw err;
    }
  }

  async function runRequest(
    url: string,
    externalSignal?: AbortSignal,
    parentDeadline?: DeadlineHandle,
  ): Promise<FlareSolverrResult> {
    if (externalSignal?.aborted) return signalAbortedResult(parentDeadline);
    try {
      return await doRequest(url, externalSignal, parentDeadline);
    } catch (err) {
      if (externalSignal?.aborted || isAbortLikeError(err)) {
        return signalAbortedResult(parentDeadline);
      }
      throw err;
    }
  }

  async function requestGet(
    url: string,
    externalSignal?: AbortSignal,
    parentDeadline?: DeadlineHandle,
  ): Promise<FlareSolverrResult> {
    const signal = externalSignal ?? parentDeadline?.signal;
    const release = await acquireSlot(signal);
    if (!release) return signalAbortedResult(parentDeadline);
    try {
      return await runRequest(url, signal, parentDeadline);
    } finally {
      release();
    }
  }

  return { requestGet };
}

export type FlareSolverrClient = ReturnType<typeof createFlareSolverrClient>;
