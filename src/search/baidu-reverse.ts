import type { WebHit } from "../engines/web.js";
import { classifyFetchError, type ImageInput, type SourceCall, type SourceError } from "./sources.js";
import { createDeadline, type Deadline, withAbortSignal } from "../engines/native/shared.js";

/**
 * 百度识图附加源（ADR-0012）：**中文 / 国内图**反查。
 *
 * 无官方 API，走抓网页三步（已在本机实测跑通；字段名出处：kitUIN/PicImageSearch
 * `engines/baidu.py` / `model/baidu.py`，MIT）：
 *
 *   ① POST https://graph.baidu.com/upload    header `Acs-Token: ""`
 *        multipart：from=pc、image=<bytes>    → {"status":0,"msg":"Success","data":{"url":"…"}}
 *   ② GET  data.url → HTML，内含 `window.cardData = [...]`
 *   ③ 解析 cardData：
 *        cardName=="same"    → tplData.list[]{ url, image_src }  完全相同图
 *        cardName=="simipic" → tplData.firstUrl → GET → {data:{list:[{thumbUrl,fromUrl,width,height}]}} 相似图
 *
 * ⚠️ 抓取实现：百度改版 / 风控即失效。失败只报结构化错误，不拖垮其它源。
 * 注：本机实测发现 **纯 IPv6 出口会被百度 Reject**；网关的 `fetch`（undici 的
 * Happy Eyeballs）会挑 IPv4，正常。用 curl 调试时需加 `-4`。
 */

export interface BaiduReverseOptions {
  timeoutMs: number;
  maxResults: number;
  /** 图片大小上限（URL 输入时要先下载）。 */
  maxBytes: number;
  /** 覆盖服务基址（仅测试用）。 */
  baseUrl?: string;
}

export interface BaiduCard {
  cardName?: string;
  tplData?: Record<string, unknown>;
  [k: string]: unknown;
}

interface BaiduSimipicDetail {
  data?: { list?: unknown };
}

interface BaiduImagePayload {
  bytes: Uint8Array;
  filename: string;
  mime: string;
}

interface BaiduUploadResponse {
  status?: number;
  msg?: string;
  data?: { url?: string };
}

interface BaiduUploadOk {
  ok: true;
  up: BaiduUploadResponse;
}

function asString(v: unknown): string | undefined {
  return typeof v === "string" && v.trim().length > 0 ? v.trim() : undefined;
}

function firstString(...values: unknown[]): string | undefined {
  for (const value of values) {
    const s = asString(value);
    if (s) return s;
  }
  return undefined;
}

function hostOf(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    return new URL(url).host;
  } catch {
    return undefined;
  }
}

/** 从结果页 HTML 里抠出 `window.cardData` 数组；结构变化时返回 undefined。 */
export function extractBaiduCardData(html: string): BaiduCard[] | undefined {
  const m = /window\.cardData\s*=\s*(\[[\s\S]*?\])\s*;/.exec(html);
  if (!m) return undefined;
  try {
    const parsed: unknown = JSON.parse(m[1]);
    return Array.isArray(parsed) ? (parsed as BaiduCard[]) : undefined;
  } catch {
    return undefined;
  }
}

function sameTitle(it: Record<string, unknown>, host: string | undefined): string {
  const title = asString(it.title);
  if (title) return title;
  return host ? `图片来源：${host}` : "百度识图：完全相同";
}

/** 完全相同图（same.list[]）→ WebHit。 */
function sameItemToResult(it: Record<string, unknown>): WebHit | undefined {
  const img = firstString(it.image_src, it.imageSrc);
  const url = firstString(it.url, it.fromUrl);
  if (!img && !url) return undefined;
  const host = hostOf(url);
  return {
    url: url ?? img,
    title: sameTitle(it, host),
    content: "百度识图 · 完全相同",
    engine: "baidu",
    // 百度不提供相似度（PicImageSearch 亦已废弃该字段）→ 给「完全相同图」一个强分，
    // 只为让它在统一排序里不至于永远垫底；不是跨源融合打分（见 ADR-0012）。
    score: 1,
    imgSrc: img,
    thumbnailSrc: img,
  };
}

function similarImage(it: Record<string, unknown>): string | undefined {
  return firstString(it.thumbUrl, it.image_src, it.middleUrl, it.objUrl);
}

function similarSourceUrl(it: Record<string, unknown>): string | undefined {
  return firstString(it.fromUrl, it.url);
}

function asDimension(v: unknown): number | undefined {
  return typeof v === "number" ? v : undefined;
}

function similarResolution(it: Record<string, unknown>): string | undefined {
  const w = asDimension(it.width);
  const h = asDimension(it.height);
  if (w === undefined || h === undefined) return undefined;
  return `${w} x ${h}`;
}

function similarTitle(it: Record<string, unknown>, host: string | undefined): string {
  const rawTitle = it.title;
  const title = Array.isArray(rawTitle) ? asString(rawTitle[0]) : asString(rawTitle);
  if (title) return title;
  return host ? `相似图：${host}` : "百度识图：相似图";
}

function similarResultUrl(
  it: Record<string, unknown>,
  url: string | undefined,
  img: string | undefined,
): string | undefined {
  return url ?? asString(it.objUrl) ?? img;
}

/** 相似图（simipic 详情 data.list[]）→ WebHit。 */
function similarItemToResult(it: Record<string, unknown>): WebHit | undefined {
  const img = similarImage(it);
  const url = similarSourceUrl(it);
  if (!img && !url) return undefined;
  const host = hostOf(url);
  return {
    url: similarResultUrl(it, url, img),
    title: similarTitle(it, host),
    content: "百度识图 · 相似图",
    engine: "baidu",
    // 「相似图」给中位分（同上，仅为排序可比的约定）
    score: 0.5,
    imgSrc: img,
    thumbnailSrc: img,
    resolution: similarResolution(it),
  };
}

function appendMappedHits(
  out: WebHit[],
  items: unknown,
  mapItem: (it: Record<string, unknown>) => WebHit | undefined,
): void {
  if (!Array.isArray(items)) return;
  for (const it of items) {
    if (!it || typeof it !== "object") continue;
    const r = mapItem(it as Record<string, unknown>);
    if (r) out.push(r);
  }
}

function findCardTplData(cards: BaiduCard[], cardName: string): Record<string, unknown> | undefined {
  const card = cards.find((c) => c.cardName === cardName);
  if (!card) return undefined;
  return card.tplData ? card.tplData : undefined;
}

/** cardData + 相似图详情 → 候选（完全相同图在前，相似图在后）。 */
export function baiduToResults(
  cards: BaiduCard[],
  simipicDetail: BaiduSimipicDetail | undefined,
  maxResults: number,
): WebHit[] {
  const out: WebHit[] = [];
  const sameData = findCardTplData(cards, "same");
  appendMappedHits(out, sameData ? sameData.list : undefined, sameItemToResult);
  appendMappedHits(out, simipicDetail?.data?.list, similarItemToResult);
  return out.slice(0, Math.max(0, maxResults));
}

function requestFailure(
  err: unknown,
  deadline: Deadline,
  timeoutMs: number,
  label: string,
): SourceError {
  if (!deadline.timedOut() && deadline.canceled()) {
    return { kind: "timeout", message: `${label} 请求已取消或超时` };
  }
  return classifyFetchError(err, timeoutMs, label, deadline.timedOut());
}

function canceledResult(label: string): SourceCall {
  return { ok: false, error: { kind: "timeout", message: `${label} 请求已取消或超时` } };
}

type BaiduDeadlineStart = { ok: true; deadline: Deadline } | { ok: false; result: SourceCall };

function startBaiduDeadline(
  signal: AbortSignal | undefined,
  timeoutMs: number,
  label: string,
): BaiduDeadlineStart {
  if (signal?.aborted) return { ok: false, result: canceledResult(label) };
  const deadline = createDeadline(signal, timeoutMs);
  if (deadline.signal.aborted) {
    deadline.dispose();
    return { ok: false, result: canceledResult(label) };
  }
  return { ok: true, deadline };
}

async function cancelResponseBody(res: Response): Promise<void> {
  const body = res.body;
  if (body) await body.cancel().catch(() => {});
}

function responseMime(res: Response): string {
  const raw = res.headers.get("content-type") ?? "image/jpeg";
  const head = raw.split(";")[0]?.trim();
  return head || "image/jpeg";
}

function baiduBaseUrl(baseUrl: string | undefined): string {
  return (baseUrl ?? "https://graph.baidu.com").replace(/\/+$/, "");
}

type BaiduDownload = { ok: true; payload: BaiduImagePayload } | { ok: false; result: SourceCall };

async function readBaiduDownload(
  res: Response,
  opts: BaiduReverseOptions,
  deadline: Deadline,
): Promise<BaiduDownload> {
  const buf = new Uint8Array(await withAbortSignal(res.arrayBuffer(), deadline.signal));
  if (opts.maxBytes > 0 && buf.byteLength > opts.maxBytes) {
    return {
      ok: false,
      result: {
        ok: false,
        error: { kind: "api", message: `百度识图：图片 ${buf.byteLength} 字节，超过上限 ${opts.maxBytes}` },
      },
    };
  }
  return {
    ok: true,
    payload: { bytes: buf, filename: "image", mime: responseMime(res) },
  };
}

async function downloadBaiduImage(
  url: string,
  opts: BaiduReverseOptions,
  signal?: AbortSignal,
): Promise<BaiduDownload> {
  const label = "百度识图（下载图片）";
  const started = startBaiduDeadline(signal, opts.timeoutMs, label);
  if (!started.ok) return { ok: false, result: started.result };
  const deadline = started.deadline;
  try {
    const res = await withAbortSignal(
      fetch(url, { signal: deadline.signal, redirect: "follow" }),
      deadline.signal,
    );
    if (!res.ok) {
      await cancelResponseBody(res);
      return {
        ok: false,
        result: {
          ok: false,
          error: { kind: "http", status: res.status, message: `百度识图：下载待查图片 HTTP ${res.status}` },
        },
      };
    }
    if (deadline.signal.aborted) {
      await cancelResponseBody(res);
      return { ok: false, result: canceledResult(label) };
    }
    return await readBaiduDownload(res, opts, deadline);
  } catch (err) {
    return {
      ok: false,
      result: { ok: false, error: requestFailure(err, deadline, opts.timeoutMs, label) },
    };
  } finally {
    deadline.dispose();
  }
}

async function prepareBaiduPayload(
  opts: BaiduReverseOptions,
  input: ImageInput,
  signal?: AbortSignal,
): Promise<BaiduDownload> {
  if (input.kind === "bytes") {
    return {
      ok: true,
      payload: { bytes: input.bytes, filename: input.filename, mime: input.mime },
    };
  }
  return downloadBaiduImage(input.url, opts, signal);
}

function buildBaiduUploadForm(payload: BaiduImagePayload): FormData {
  const form = new FormData();
  form.append("from", "pc");
  form.append("image", new Blob([payload.bytes as BlobPart], { type: payload.mime }), payload.filename);
  return form;
}

function parseBaiduUploadJson(text: string): { ok: true; value: BaiduUploadResponse } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) as BaiduUploadResponse };
  } catch {
    return { ok: false };
  }
}

async function readBaiduUpload(
  res: Response,
  deadline: Deadline,
): Promise<BaiduUploadOk | { ok: false; result: SourceCall }> {
  if (!res.ok) {
    await cancelResponseBody(res);
    return {
      ok: false,
      result: { ok: false, error: { kind: "http", status: res.status, message: `百度识图上传 HTTP ${res.status}` } },
    };
  }
  if (deadline.signal.aborted) {
    await cancelResponseBody(res);
    return { ok: false, result: canceledResult("百度识图") };
  }
  const text = await withAbortSignal(res.text(), deadline.signal);
  const parsed = parseBaiduUploadJson(text);
  if (!parsed.ok) {
    return { ok: false, result: { ok: false, error: { kind: "invalid_json", message: "百度识图上传返回非 JSON" } } };
  }
  return { ok: true, up: parsed.value };
}

async function uploadBaiduImage(
  base: string,
  opts: BaiduReverseOptions,
  payload: BaiduImagePayload,
  signal?: AbortSignal,
): Promise<BaiduUploadOk | { ok: false; result: SourceCall }> {
  const started = startBaiduDeadline(signal, opts.timeoutMs, "百度识图");
  if (!started.ok) return { ok: false, result: started.result };
  const deadline = started.deadline;
  try {
    const form = buildBaiduUploadForm(payload);
    const res = await withAbortSignal(
      fetch(`${base}/upload`, {
        method: "POST",
        headers: { "Acs-Token": "" },
        body: form,
        signal: deadline.signal,
        redirect: "follow",
      }),
      deadline.signal,
    );
    return await readBaiduUpload(res, deadline);
  } catch (err) {
    return {
      ok: false,
      result: { ok: false, error: requestFailure(err, deadline, opts.timeoutMs, "百度识图") },
    };
  } finally {
    deadline.dispose();
  }
}

function baiduUploadUrl(up: BaiduUploadResponse): { ok: true; url: string } | { ok: false; result: SourceCall } {
  const dataUrl = up.data?.url;
  if (typeof dataUrl === "string" && dataUrl.length > 0) return { ok: true, url: dataUrl };
  const statusPart = up.status !== undefined ? `status=${up.status}` : "";
  const msg = [statusPart, up.msg ?? ""].filter(Boolean).join(" ");
  return {
    ok: false,
    result: { ok: false, error: { kind: "api", message: `百度识图上传被拒（${msg || "无 data.url"}）` } },
  };
}

async function fetchBaiduResultPage(
  url: string,
  opts: BaiduReverseOptions,
  signal?: AbortSignal,
): Promise<{ ok: true; html: string } | { ok: false; result: SourceCall }> {
  const started = startBaiduDeadline(signal, opts.timeoutMs, "百度识图");
  if (!started.ok) return { ok: false, result: started.result };
  const deadline = started.deadline;
  try {
    const res = await withAbortSignal(
      fetch(url, { signal: deadline.signal, redirect: "follow" }),
      deadline.signal,
    );
    if (!res.ok) {
      await cancelResponseBody(res);
      return {
        ok: false,
        result: {
          ok: false,
          error: { kind: "http", status: res.status, message: `百度识图结果页 HTTP ${res.status}` },
        },
      };
    }
    if (deadline.signal.aborted) {
      await cancelResponseBody(res);
      return { ok: false, result: canceledResult("百度识图") };
    }
    const html = await withAbortSignal(res.text(), deadline.signal);
    return { ok: true, html };
  } catch (err) {
    return {
      ok: false,
      result: { ok: false, error: requestFailure(err, deadline, opts.timeoutMs, "百度识图") },
    };
  } finally {
    deadline.dispose();
  }
}

function baiduCardsOrError(html: string): { ok: true; cards: BaiduCard[] } | { ok: false; result: SourceCall } {
  const cards = extractBaiduCardData(html);
  if (!cards) {
    return {
      ok: false,
      result: { ok: false, error: { kind: "api", message: "百度识图结果页结构变化（未找到 cardData）" } },
    };
  }
  return { ok: true, cards };
}

function hasNoResult(cards: BaiduCard[]): boolean {
  return cards.some((c) => c.cardName === "noresult");
}

function simipicFirstUrl(cards: BaiduCard[]): string | undefined {
  const simipic = findCardTplData(cards, "simipic");
  if (!simipic) return undefined;
  return asString(simipic.firstUrl);
}

function parseBaiduDetail(text: string): BaiduSimipicDetail | undefined {
  try {
    return JSON.parse(text) as BaiduSimipicDetail;
  } catch {
    return undefined;
  }
}

async function fetchBaiduSimipicDetail(
  firstUrl: string,
  opts: BaiduReverseOptions,
  signal?: AbortSignal,
): Promise<{ ok: true; detail?: BaiduSimipicDetail } | { ok: false; result: SourceCall }> {
  const started = startBaiduDeadline(signal, opts.timeoutMs, "百度识图");
  if (!started.ok) return { ok: false, result: started.result };
  const deadline = started.deadline;
  try {
    const res = await withAbortSignal(
      fetch(firstUrl, { signal: deadline.signal, redirect: "follow" }),
      deadline.signal,
    );
    if (!res.ok) {
      await cancelResponseBody(res);
      return { ok: true };
    }
    if (deadline.signal.aborted) {
      await cancelResponseBody(res);
      return { ok: false, result: canceledResult("百度识图") };
    }
    const text = await withAbortSignal(res.text(), deadline.signal);
    return { ok: true, detail: parseBaiduDetail(text) };
  } catch (err) {
    if (deadline.canceled()) {
      return {
        ok: false,
        result: { ok: false, error: requestFailure(err, deadline, opts.timeoutMs, "百度识图") },
      };
    }
    return { ok: true };
  } finally {
    deadline.dispose();
  }
}

async function fetchBaiduDetailForCards(
  cards: BaiduCard[],
  opts: BaiduReverseOptions,
  signal?: AbortSignal,
): Promise<{ ok: true; detail?: BaiduSimipicDetail } | { ok: false; result: SourceCall }> {
  const firstUrl = simipicFirstUrl(cards);
  if (!firstUrl) return { ok: true };
  return fetchBaiduSimipicDetail(firstUrl, opts, signal);
}

async function finishBaiduResults(
  html: string,
  opts: BaiduReverseOptions,
  signal: AbortSignal | undefined,
  start: number,
): Promise<SourceCall> {
  const parsed = baiduCardsOrError(html);
  if (!parsed.ok) return parsed.result;
  if (hasNoResult(parsed.cards)) {
    return { ok: true, results: [], latencyMs: Date.now() - start };
  }
  const detail = await fetchBaiduDetailForCards(parsed.cards, opts, signal);
  if (!detail.ok) return detail.result;
  return {
    ok: true,
    results: baiduToResults(parsed.cards, detail.detail, opts.maxResults),
    latencyMs: Date.now() - start,
  };
}

async function searchBaiduWithPayload(
  base: string,
  opts: BaiduReverseOptions,
  payload: BaiduImagePayload,
  signal: AbortSignal | undefined,
  start: number,
): Promise<SourceCall> {
  const uploaded = await uploadBaiduImage(base, opts, payload, signal);
  if (!uploaded.ok) return uploaded.result;
  const dataUrl = baiduUploadUrl(uploaded.up);
  if (!dataUrl.ok) return dataUrl.result;
  const page = await fetchBaiduResultPage(dataUrl.url, opts, signal);
  if (!page.ok) return page.result;
  return finishBaiduResults(page.html, opts, signal, start);
}

/**
 * 跑百度识图三步。URL 输入时先把图下载成字节（百度只吃文件上传）。
 * 失败不抛裸异常，返回结构化错误。
 */
export async function searchBaiduReverse(
  opts: BaiduReverseOptions,
  input: ImageInput,
  signal?: AbortSignal,
): Promise<SourceCall> {
  const start = Date.now();
  const base = baiduBaseUrl(opts.baseUrl);
  if (signal?.aborted) return canceledResult("百度识图");

  const prepared = await prepareBaiduPayload(opts, input, signal);
  if (!prepared.ok) return prepared.result;
  return searchBaiduWithPayload(base, opts, prepared.payload, signal, start);
}
