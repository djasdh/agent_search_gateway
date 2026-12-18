import type { WebHit } from "../engines/web.js";
import { classifyFetchError, type SourceCall, type SourceError } from "./sources.js";
import { createDeadline, type Deadline, withAbortSignal } from "../engines/native/shared.js";

/**
 * 反向图搜（以图搜图）的**网关侧附加源**（ADR-0010）。
 *
 * 触发类别（默认 `search_by_image`）由两边共同满足：searxng 侧由 tineye 引擎
 * 承担（`settings.yml` 给引擎声明该类别即可，网关不点名引擎），网关侧再并发
 * 扇出 trace.moe。两边产出统一成 `WebHit` 后按统一对象身份合并，再进入统一融合排序
 * （多源按源内名次归一化融合，不直接比较跨源原始分）—— 网关不新增源级路由。
 *
 * 契约：「图就是 query」。searxng 的 `online_url_search` 只在 query 里出现
 * `http(s)://…` 时触发，trace.moe 也从同一处取图片 URL，因此**同一个 query**
 * 就是图片 URL 本身；本模块不做任何额外输入字段。
 */

/** 从 query 里抠图片 URL：与 searxng `online_url_search` 的 `search_syntax.http` 同形。 */
export const IMAGE_URL_RE = /https?:\/\/[^ ]*/;

export function extractImageUrl(query: string): string | undefined {
  const m = IMAGE_URL_RE.exec(query ?? "");
  return m ? m[0] : undefined;
}

// ── trace.moe（api.trace.moe，免 key） ──
// 文档: https://soruly.github.io/trace.moe-api/
// 限制: 免费额度按 IP 计（100 次/日）、并发 1；ToS 禁商用转售。
// 参数只用了实测确认过的 `url` 与 `anilistInfo`（后者带回标题/站点链接）。

export interface TraceMoeTitle {
  native?: string;
  romaji?: string;
  chinese?: string;
  english?: string;
}

export interface TraceMoeAnime {
  id?: number;
  idMal?: number;
  title?: TraceMoeTitle;
  siteUrl?: string;
  format?: string;
  isAdult?: boolean;
}

export interface TraceMoeMatch {
  /** `anilistInfo=1` 时是对象；不带该参数时是纯数字 id。 */
  anilist?: TraceMoeAnime | number;
  filename?: string;
  episode?: number | string | null;
  from?: number;
  at?: number;
  to?: number;
  duration?: number;
  similarity?: number;
  /** 匹配帧的预览视频（mp4）。 */
  video?: string;
  /** 匹配帧的预览图（jpeg）。 */
  image?: string;
}

export interface TraceMoeResponse {
  /** 每日配额上限。 */
  quota?: number;
  quotaUsed?: number;
  frameCount?: number;
  /** 业务错误（HTTP 200 也可能是错误，如 "Invalid image url"）。 */
  error?: string;
  result?: TraceMoeMatch[];
}

/** 秒 → `mm:ss` / `hh:mm:ss`。 */
function formatTime(seconds: number): string {
  const total = Math.max(0, Math.round(seconds));
  const s = total % 60;
  const m = Math.floor(total / 60) % 60;
  const h = Math.floor(total / 3600);
  const pad = (n: number) => String(n).padStart(2, "0");
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

function animeTitle(title: TraceMoeTitle | undefined): string | undefined {
  if (!title) return undefined;
  for (const t of [title.chinese, title.romaji, title.native, title.english]) {
    if (typeof t === "string" && t.trim().length > 0) return t.trim();
  }
  return undefined;
}

/** 文件名去扩展名（仅作标题兜底）。 */
function stripExtension(filename: string | undefined): string | undefined {
  if (!filename) return undefined;
  const t = filename.replace(/\.[a-z0-9]{2,5}$/i, "").trim();
  return t.length > 0 ? t : undefined;
}

function anilistInfo(m: TraceMoeMatch): TraceMoeAnime | undefined {
  return typeof m.anilist === "object" && m.anilist !== null ? m.anilist : undefined;
}

function anilistId(m: TraceMoeMatch, anime: TraceMoeAnime | undefined): number | undefined {
  if (anime && anime.id != null) return anime.id;
  return typeof m.anilist === "number" ? m.anilist : undefined;
}

function episodeLabel(episode: TraceMoeMatch["episode"]): string | undefined {
  if (episode === null || episode === undefined) return undefined;
  return String(episode);
}

function matchTitle(m: TraceMoeMatch, anime: TraceMoeAnime | undefined): string {
  const title = anime ? animeTitle(anime.title) : undefined;
  return title ?? stripExtension(m.filename) ?? "动画截图匹配";
}

function matchUrl(
  m: TraceMoeMatch,
  anime: TraceMoeAnime | undefined,
  animeId: number | undefined,
): string | undefined {
  const siteUrl = anime?.siteUrl;
  if (siteUrl != null) return siteUrl;
  if (animeId) return `https://anilist.co/anime/${animeId}`;
  return m.video ?? m.image;
}

function matchDisplayTitle(base: string, episode: string | undefined): string {
  return episode ? `${base} · 第 ${episode} 集` : base;
}

function matchDetail(m: TraceMoeMatch, episode: string | undefined, base: string): string {
  const detail: string[] = [];
  if (typeof m.similarity === "number") detail.push(`相似度 ${(m.similarity * 100).toFixed(1)}%`);
  if (episode) detail.push(`第 ${episode} 集`);
  if (typeof m.at === "number") detail.push(`出现于 ${formatTime(m.at)}`);
  const fallbackName = stripExtension(m.filename);
  if (fallbackName && fallbackName !== base) detail.push(`文件名 ${m.filename}`);
  return detail.join(" · ");
}

/** 单条 trace.moe 匹配 → WebHit。 */
function toWebHit(m: TraceMoeMatch): WebHit {
  const anime = anilistInfo(m);
  const animeId = anilistId(m, anime);
  const episode = episodeLabel(m.episode);
  const base = matchTitle(m, anime);

  return {
    // 来源页：优先 AniList 条目页；无 AniList 信息时退到匹配帧的预览视频。
    url: matchUrl(m, anime, animeId),
    title: matchDisplayTitle(base, episode),
    content: matchDetail(m, episode, base),
    engine: "tracemoe",
    score: typeof m.similarity === "number" ? m.similarity : undefined,
    imgSrc: m.image,
    thumbnailSrc: m.image,
  };
}

/**
 * trace.moe 响应 → 候选列表：按相似度降序取前 N。
 *
 * 同一帧常被多个压制组各自收录（similarity 相同、AniList id 相同），后续
 * 清洗会按统一对象身份去重，因此这里只需保证**高分在前**，
 * 让去重后留下的是最像的那条。
 */
export function traceMoeToResults(resp: TraceMoeResponse, maxResults: number): WebHit[] {
  const matches = Array.isArray(resp.result) ? resp.result : [];
  return matches
    .filter((m) => typeof m?.image === "string" && m.image.length > 0)
    .slice()
    .sort((a, b) => (b.similarity ?? 0) - (a.similarity ?? 0))
    .slice(0, Math.max(0, maxResults))
    .map(toWebHit);
}

function traceMoeCanceled(): SourceCall {
  return { ok: false, error: { kind: "timeout", message: "trace.moe 请求已取消或超时" } };
}

function traceMoeFailure(err: unknown, deadline: Deadline, timeoutMs: number): SourceError {
  if (!deadline.timedOut() && deadline.canceled()) {
    return { kind: "timeout", message: "trace.moe 请求已取消或超时" };
  }
  return classifyFetchError(err, timeoutMs, "trace.moe", deadline.timedOut());
}

type TraceMoeStart = { ok: true; deadline: Deadline } | { ok: false; result: SourceCall };

function startTraceMoeDeadline(externalSignal: AbortSignal | undefined, timeoutMs: number): TraceMoeStart {
  if (externalSignal?.aborted) return { ok: false, result: traceMoeCanceled() };
  const deadline = createDeadline(externalSignal, timeoutMs);
  if (deadline.signal.aborted) {
    deadline.dispose();
    return { ok: false, result: traceMoeCanceled() };
  }
  return { ok: true, deadline };
}

async function cancelResponseBody(res: Response): Promise<void> {
  const body = res.body;
  if (body) await body.cancel().catch(() => {});
}

async function readTraceMoeText(
  res: Response,
  deadline: Deadline,
): Promise<{ ok: true; text: string } | { ok: false; result: SourceCall }> {
  if (!res.ok) {
    await cancelResponseBody(res);
    return {
      ok: false,
      result: { ok: false, error: { kind: "http", status: res.status, message: `trace.moe HTTP ${res.status}` } },
    };
  }
  if (deadline.signal.aborted) {
    await cancelResponseBody(res);
    return { ok: false, result: traceMoeCanceled() };
  }
  return { ok: true, text: await withAbortSignal(res.text(), deadline.signal) };
}

function parseTraceMoeJson(text: string): { ok: true; data: TraceMoeResponse } | { ok: false } {
  try {
    return { ok: true, data: JSON.parse(text) as TraceMoeResponse };
  } catch {
    return { ok: false };
  }
}

function traceMoeApiError(data: TraceMoeResponse): SourceError | undefined {
  if (typeof data.error !== "string" || data.error.length === 0) return undefined;
  const quotaNote =
    data.quota && data.quotaUsed !== undefined ? `（配额 ${data.quotaUsed}/${data.quota}）` : "";
  return { kind: "api", message: `${data.error}${quotaNote}` };
}

function traceMoeDataResult(data: TraceMoeResponse, maxResults: number, latencyMs: number): SourceCall {
  const apiError = traceMoeApiError(data);
  if (apiError) return { ok: false, error: apiError };
  return {
    ok: true,
    results: traceMoeToResults(data, maxResults),
    latencyMs,
    quota: data.quota,
    quotaUsed: data.quotaUsed,
  };
}

/** 调 trace.moe 并按统一口径解析。失败不抛裸异常，返回结构化错误。 */
async function callTraceMoe(
  url: string,
  timeoutMs: number,
  init: RequestInit,
  maxResults: number,
  externalSignal?: AbortSignal,
): Promise<SourceCall> {
  const start = Date.now();
  const started = startTraceMoeDeadline(externalSignal, timeoutMs);
  if (!started.ok) return started.result;
  const deadline = started.deadline;
  try {
    const res = await withAbortSignal(
      fetch(url, { ...init, signal: deadline.signal, redirect: "follow" }),
      deadline.signal,
    );
    const latencyMs = Date.now() - start;
    const body = await readTraceMoeText(res, deadline);
    if (!body.ok) return body.result;
    const parsed = parseTraceMoeJson(body.text);
    if (!parsed.ok) {
      return { ok: false, error: { kind: "invalid_json", message: "trace.moe 返回非 JSON" } };
    }
    return traceMoeDataResult(parsed.data, maxResults, latencyMs);
  } catch (err) {
    return { ok: false, error: traceMoeFailure(err, deadline, timeoutMs) };
  } finally {
    deadline.dispose();
  }
}

/** 按图片 URL 调 trace.moe（`GET /search?url=`）。 */
export function searchTraceMoe(
  baseUrl: string,
  timeoutMs: number,
  imageUrl: string,
  maxResults: number,
  externalSignal?: AbortSignal,
): Promise<SourceCall> {
  const params = new URLSearchParams();
  params.set("url", imageUrl);
  params.set("anilistInfo", "1");
  const url = `${baseUrl.replace(/\/+$/, "")}/search?${params.toString()}`;
  return callTraceMoe(url, timeoutMs, {}, maxResults, externalSignal);
}

/**
 * 直接把图片字节上传给 trace.moe（`POST /search`，multipart 字段 `image`）。
 *
 * 本地图片（`image_path`）走这条：**不经图床**，图不外流，因此图床不可用时
 * trace.moe 这一半仍然可用。实测三种形态都收（`image` / `file` / raw body）。
 */
export function searchTraceMoeUpload(
  baseUrl: string,
  timeoutMs: number,
  bytes: Uint8Array,
  filename: string,
  mime: string,
  maxResults: number,
  externalSignal?: AbortSignal,
): Promise<SourceCall> {
  const params = new URLSearchParams();
  params.set("anilistInfo", "1");
  const url = `${baseUrl.replace(/\/+$/, "")}/search?${params.toString()}`;
  const form = new FormData();
  form.append("image", new Blob([bytes as BlobPart], { type: mime }), filename);
  return callTraceMoe(url, timeoutMs, { method: "POST", body: form }, maxResults, externalSignal);
}
