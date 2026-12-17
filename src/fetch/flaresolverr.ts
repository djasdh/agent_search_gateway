import { Semaphore } from "../utils/semaphore.js";
import { isAbortLikeError, startTimeout } from "../utils/timeout.js";
import { assertPublicHttpUrl } from "./ssrf.js";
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
  async function requestGet(url: string, externalSignal?: AbortSignal): Promise<FlareSolverrResult> {
    if (externalSignal?.aborted) {
      return { ok: false, errorKind: "timeout", errorMessage: "FlareSolverr 请求已取消" };
    }
    let release: (() => void) | undefined;
    try {
      release = await sem.acquire(externalSignal);
      return await doRequest(url, externalSignal);
    } catch (err) {
      if (externalSignal?.aborted || isAbortLikeError(err)) {
        return { ok: false, errorKind: "timeout", errorMessage: "FlareSolverr 请求已取消" };
      }
      throw err;
    } finally {
      release?.();
    }
  }

  async function doRequest(url: string, externalSignal?: AbortSignal): Promise<FlareSolverrResult> {
    // FlareSolverr 会自行解析并访问 URL，网关必须前置校验协议 + 内网（SSRF）
    const check = await assertPublicHttpUrl(url, {
      exemptCidrs: deps.ssrf.private_ip_exempt_cidrs,
      enabled: deps.ssrf.block_private_ips,
    });
    if (!check.ok) {
      return {
        ok: false,
        errorKind: "blocked",
        errorMessage:
          check.reason === "private_ip"
            ? `SSRF 防护：拒绝内网地址 ${url}`
            : `非法 URL: ${url}`,
      };
    }
    if (externalSignal?.aborted) {
      return { ok: false, errorKind: "timeout", errorMessage: "FlareSolverr 请求已取消" };
    }

    const timeout = startTimeout(deps.flaresolverr.timeout_ms);
    const signal = externalSignal ? AbortSignal.any([timeout.signal, externalSignal]) : timeout.signal;
    try {
      const res = await fetch(`${deps.flaresolverr.url}/v1`, {
        method: "POST",
        signal,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          cmd: "request.get",
          url,
          maxTimeout: deps.flaresolverr.timeout_ms,
          returnOnlyCookies: false,
        }),
      });

      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        return { ok: false, errorKind: "http", errorMessage: `FlareSolverr HTTP ${res.status}` };
      }

      // 限制读取 body
      const reader = res.body?.getReader();
      if (!reader) {
        return { ok: false, errorKind: "network", errorMessage: "FlareSolverr 无响应体" };
      }
      const chunks: Uint8Array[] = [];
      let received = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        received += value.byteLength;
        if (received > MAX_BODY_BYTES) {
          await reader.cancel().catch(() => {});
          return { ok: false, errorKind: "too_large", errorMessage: "FlareSolverr 响应过大" };
        }
        chunks.push(value);
      }

      let data: V1Response;
      try {
        data = JSON.parse(Buffer.concat(chunks).toString("utf-8")) as V1Response;
      } catch {
        return { ok: false, errorKind: "invalid_json", errorMessage: "FlareSolverr 返回非 JSON" };
      }

      if (data.status !== "ok") {
        return { ok: false, errorKind: "not_ok", errorMessage: data.message ?? "FlareSolverr 处理失败" };
      }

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
    } catch (err) {
      const e = err as Error;
      if (externalSignal?.aborted) {
        return { ok: false, errorKind: "timeout", errorMessage: "FlareSolverr 请求已取消" };
      }
      if (timeout.timedOut() || isAbortLikeError(e)) {
        return { ok: false, errorKind: "timeout", errorMessage: `FlareSolverr 超时 (>${deps.flaresolverr.timeout_ms}ms)` };
      }
      return { ok: false, errorKind: "network", errorMessage: e.message };
    } finally {
      timeout.dispose();
    }
  }

  return { requestGet };
}

export type FlareSolverrClient = ReturnType<typeof createFlareSolverrClient>;
