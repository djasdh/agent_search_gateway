import { buffer } from "node:stream/consumers";
import { extractImageUrl } from "../../search/reverse-image.js";
import type { ImageInput, SourceCall, SourceError } from "../../search/sources.js";
import type { EngineProviderContext, GatewaySearchError, GatewaySearchResult } from "../provider.js";
import { webSearchResult } from "../web.js";

type ReverseInputResult =
  | { ok: true; input: ImageInput }
  | { ok: false; error: GatewaySearchError };

async function resolveFileInput(query: string, ctx: EngineProviderContext): Promise<ReverseInputResult> {
  const file = ctx.files?.get(query);
  const stream = file && ctx.files?.openReadStream(query);
  if (!file || !stream) {
    return { ok: false, error: { kind: "invalid", message: "图片引用不可用" } };
  }
  return {
    ok: true,
    input: { kind: "bytes", bytes: await buffer(stream), filename: file.name, mime: file.contentType },
  };
}

function resolveUrlInput(query: string): ReverseInputResult {
  const url = extractImageUrl(query);
  if (!url) return { ok: false, error: { kind: "invalid", message: "缺少图片地址" } };
  return { ok: true, input: { kind: "url", url } };
}

function resolveReverseInput(query: string, ctx: EngineProviderContext): Promise<ReverseInputResult> | ReverseInputResult {
  if (query.startsWith("file@")) return resolveFileInput(query, ctx);
  return resolveUrlInput(query);
}

function mapSourceErrorKind(kind: SourceError["kind"]): GatewaySearchError["kind"] {
  if (kind === "http") return "api";
  if (kind === "invalid_json") return "invalid";
  return kind;
}

function reverseFailure(error: SourceError): GatewaySearchError {
  return {
    kind: mapSourceErrorKind(error.kind),
    message: error.message,
    status: error.status,
    retryable: error.kind === "timeout" || error.kind === "network",
  };
}

/** 仅内置反图客户端使用字节或 URL；注册表和调度器只传查询字符串。 */
export async function searchReverse(
  query: string,
  ctx: EngineProviderContext,
  search: (input: ImageInput) => Promise<SourceCall>,
): Promise<GatewaySearchResult> {
  const started = Date.now();
  const resolved = await resolveReverseInput(query, ctx);
  if (!resolved.ok) {
    return { ok: false, error: resolved.error, latencyMs: 0 };
  }

  const result = await search(resolved.input);
  if (result.ok) return webSearchResult(result.results, result.latencyMs);
  return { ok: false, error: reverseFailure(result.error), latencyMs: Date.now() - started };
}
