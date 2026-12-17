import { isAbortLikeError, startTimeout } from "../utils/timeout.js";
import { isRetiredCommercialSearxngEngine } from "../engines/searxng-policy.js";

export interface SearxngResult {
  url?: string;
  title?: string;
  content?: string;
  engine?: string;
  engines?: string[];
  /** 网关侧贡献源标识（合并后保留全部贡献源，可追溯）。 */
  sources?: string[];
  category?: string;
  publishedDate?: string | null;
  score?: number;
  /** 图片结果：图片本身的直链（searxng 图片类结果）。 */
  img_src?: string;
  /** 图片结果：缩略图直链。 */
  thumbnail_src?: string;
  /** 图片结果：分辨率，形如 `1920 x 1080`。 */
  resolution?: string;
  /** 图片结果：`img_src` 的格式（png/jpg/...）。 */
  img_format?: string;
  /** 图片结果：图片来源标注。 */
  source?: string;
  [key: string]: unknown;
}

export interface SearxngInfobox {
  infobox?: string;
  content?: string;
  urls?: Array<{ title?: string; url?: string }>;
  [key: string]: unknown;
}

export interface SearxngAnswer {
  answer: string;
  url?: string;
  template?: string;
  [key: string]: unknown;
}

export interface SearxngResponse {
  query?: string;
  results: SearxngResult[];
  answers?: SearxngAnswer[];
  corrections?: string[];
  suggestions?: string[];
  infoboxes?: SearxngInfobox[];
  unresponsive_engines?: Array<[string, string]>;
}

export interface SearchRequest {
  query: string;
  language?: string;
  safeSearch?: string;
  categories?: string;
  engines?: string;
  pageno?: number;
  /**
   * 显式源内召回目标（page 模式，语义同 SourceSearchOptions.recallLimit）。
   * 仅用于本地截取返回的单页候选，不补默认值、不发送给 SearXNG、不触发翻页；
   * 截取后的 results.length 是本地候选数，不等同于远端原始返回条数。
   */
  recallLimit?: number;
}

/** page 召回目标归一化：仅接受正的有限值并向下取整；缺省/非法值不产生截取。 */
function normalizePageRecallLimit(value: number | undefined): number | undefined {
  if (value === undefined || !Number.isFinite(value)) return undefined;
  const normalized = Math.floor(value);
  return normalized >= 1 ? normalized : undefined;
}

export interface SearchCallError {
  kind: "timeout" | "http" | "network" | "invalid_json" | "invalid";
  status?: number;
  message: string;
}

export type SearchCallResult =
  | { ok: true; data: SearxngResponse; latencyMs: number }
  | { ok: false; error: SearchCallError };

export function normalizeSafeSearch(value: string | undefined): string | undefined {
  if (!value) return undefined;
  return ["0", "1", "2"].includes(value) ? value : undefined;
}

export function normalizeLanguage(value: string | undefined): string | undefined {
  if (!value || value === "all" || value.trim() === "") return undefined;
  return value.trim();
}

/**
 * 调用 searxng JSON API。
 * 失败不抛裸异常，返回结构化错误（timeout/http/network/invalid_json）。
 */
export async function searchSearxng(
  baseUrl: string,
  timeoutMs: number,
  req: SearchRequest,
  externalSignal?: AbortSignal,
): Promise<SearchCallResult> {
  if (req.engines?.split(",").some(isRetiredCommercialSearxngEngine)) {
    return { ok: false, error: { kind: "invalid", message: "商业引擎已退出 SearXNG，请改用网关原生搜索源" } };
  }
  const params = new URLSearchParams();
  params.set("q", req.query);
  params.set("format", "json");
  if (req.pageno !== undefined && req.pageno > 1) params.set("pageno", String(req.pageno));

  const lang = normalizeLanguage(req.language);
  if (lang) params.set("language", lang);
  const ss = normalizeSafeSearch(req.safeSearch);
  if (ss) params.set("safesearch", ss);
  if (req.categories) params.set("categories", req.categories);
  if (req.engines) params.set("engines", req.engines);

  const url = `${baseUrl}/search?${params.toString()}`;
  const timeout = startTimeout(timeoutMs);
  const controller = new AbortController();
  let externallyAborted = false;
  const onExternalAbort = (): void => {
    externallyAborted = true;
    if (!controller.signal.aborted) controller.abort();
  };
  if (externalSignal?.aborted) onExternalAbort();
  else externalSignal?.addEventListener("abort", onExternalAbort, { once: true });
  const onTimeoutAbort = (): void => {
    if (!controller.signal.aborted) controller.abort();
  };
  timeout.signal.addEventListener("abort", onTimeoutAbort, { once: true });
  if (timeout.signal.aborted) onTimeoutAbort();
  const start = Date.now();

  try {
    if (controller.signal.aborted) {
      return { ok: false, error: { kind: "timeout", message: `searxng 请求已取消/超时` } };
    }
    const res = await fetch(url, { signal: controller.signal, redirect: "follow" });
    const latencyMs = Date.now() - start;
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return { ok: false, error: { kind: "http", status: res.status, message: `searxng HTTP ${res.status}` } };
    }
    const text = await res.text();
    let data: SearxngResponse;
    try {
      data = JSON.parse(text) as SearxngResponse;
    } catch {
      return { ok: false, error: { kind: "invalid_json", message: "searxng 返回非 JSON" } };
    }
    if (!data || typeof data !== "object") {
      return { ok: false, error: { kind: "invalid_json", message: "searxng 返回非 JSON" } };
    }
    if (!Array.isArray(data.results)) {
      data.results = [];
    }
    const recallLimit = normalizePageRecallLimit(req.recallLimit);
    if (recallLimit !== undefined) {
      // 仅截取本地单页候选：远端原始条数以 SearXNG 响应体为准，不向上游发送数量参数，
      // 不追加 pageno 请求；answers/corrections 等其余原始元数据保持不变。
      data.results = data.results.slice(0, recallLimit);
    }
    return { ok: true, data, latencyMs };
  } catch (err) {
    const latencyMs = Date.now() - start;
    const aborted =
      timeout.timedOut() ||
      externallyAborted ||
      isAbortLikeError(err) ||
      (controller.signal.aborted && (timeout.timedOut() || externallyAborted));
    return {
      ok: false,
      error: aborted
        ? {
            kind: "timeout",
            message: externallyAborted
              ? "searxng 请求已取消/超时"
              : `searxng 请求超时 (>${timeoutMs}ms)`,
          }
        : { kind: "network", message: err instanceof Error ? err.message : String(err) },
    };
  } finally {
    timeout.dispose();
    externalSignal?.removeEventListener("abort", onExternalAbort);
    timeout.signal.removeEventListener("abort", onTimeoutAbort);
  }
}
